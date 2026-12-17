import { execFile } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const AUTH_TIMEOUT_MS = 2 * 60 * 1000;
const EXCHANGE_TIMEOUT_MS = 10 * 1000;
/**
 * Node's default (16 KB) answers 431 to a legacy `?creds=` callback carrying
 * a large IdP token (e.g. Azure AD with many group claims). Matches Go's
 * default `http.Server` limit used by the CLI callback.
 */
const CALLBACK_MAX_HEADER_BYTES = 1024 * 1024;
const MAX_FORM_BODY_BYTES = 64 * 1024;

export interface BrowserAuthResult {
  token: string;
  creds?: Record<string, unknown>;
  expiration?: string;
}

export interface BrowserAuthOptions {
  accessType: 'saml' | 'oidc';
  authBaseUrl: string;
  accessId: string;
  port?: number;
}

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
}

export interface CallbackServerOptions {
  expectedState?: string;
  codeVerifier?: string;
}

export interface CallbackServer {
  port: number;
  redirectUri: string;
  waitForAuth: Promise<BrowserAuthResult>;
  allowLegacyFallback: () => void;
  close: () => void;
}

class BodyTooLargeError extends Error {
  constructor() {
    super('Callback request body too large');
  }
}

export function generatePkce(): PkcePair {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

export function generateState(): string {
  return randomBytes(32).toString('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function validateBrowserUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Refusing to open malformed URL in browser');
  }
  if (parsed.protocol === 'https:' && parsed.host) {
    return rawUrl;
  }
  if (
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '::1' ||
      parsed.hostname === '[::1]')
  ) {
    return rawUrl;
  }
  throw new Error(`Refusing to open non-HTTPS URL in browser: ${parsed.protocol || 'missing scheme'}`);
}

function buildLoginPath(accessType: 'saml' | 'oidc'): string {
  return accessType === 'saml' ? '/api/saml-login' : '/api/oidc-login';
}

export function buildAuthUrl(
  authBaseUrl: string,
  accessType: 'saml' | 'oidc',
  accessId: string,
  redirectUri: string,
  requestUri?: string,
): string {
  const base = authBaseUrl.replace(/\/+$/, '');
  const url = new URL(`${base}${buildLoginPath(accessType)}`);
  url.searchParams.set('access_id', accessId);
  if (requestUri) {
    url.searchParams.set('is_use_short_token', 'true');
    url.searchParams.set('response_mode', 'form_post');
    url.searchParams.set('request_uri', requestUri);
  } else {
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('is_use_short_token', 'true');
    // Legacy fallback for older Gateways without /api/auth/par.
    url.searchParams.set('response_mode', 'auth_code');
  }
  // Same as Go AKEYLESS_PRODUCT=ara for SAML/OIDC login attribution.
  url.searchParams.set('product', 'ara');
  return url.toString();
}

async function openBrowser(url: string): Promise<void> {
  const safeUrl = validateBrowserUrl(url);
  const platform = process.platform;
  if (platform === 'darwin') {
    await execFileAsync('open', [safeUrl]);
    return;
  }
  if (platform === 'win32') {
    await execFileAsync('rundll32', ['url.dll,FileProtocolHandler', safeUrl]);
    return;
  }
  await execFileAsync('xdg-open', [safeUrl]);
}

function writeSuccessPage(res: ServerResponse): void {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(
    '<html><body><p><strong>Authentication succeeded.</strong> You may close this tab and return to Claude Desktop.</p></body></html>',
  );
}

function writeErrorPage(res: ServerResponse, message: string): void {
  res.writeHead(400, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(
    `<html><body><p><strong>Authentication failed.</strong> ${escapeHtml(message)}</p></body></html>`,
  );
}

function parseCredsParam(creds: string): BrowserAuthResult {
  const parsed = JSON.parse(creds) as {
    token?: string;
    creds?: Record<string, unknown>;
    expiration?: string;
  };
  const token = parsed.token?.trim();
  if (!token) {
    throw new Error('Authentication response did not include a token');
  }
  return {
    token,
    creds: parsed.creds,
    expiration: parsed.expiration,
  };
}

function readFormBody(req: IncomingMessage, maxBytes: number): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new BodyTooLargeError());
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
  });
}

/**
 * Initiates a Pushed Authorization Request (RFC 9126) against the gateway's
 * `/api/auth/par`, matching the CLI's `pkceLoopbackFlow`.
 *
 * Returns `null` only when the gateway returns 404/405 (older gateway without
 * PAR support) so callers can fall back to the legacy `auth_code` flow.
 */
export async function pushAuthorizationRequest(
  authBaseUrl: string,
  params: {
    accessId: string;
    redirectUri: string;
    codeChallenge: string;
    state: string;
  },
): Promise<string | null> {
  const base = authBaseUrl.replace(/\/+$/, '');
  const response = await fetch(`${base}/api/auth/par`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      code_challenge: params.codeChallenge,
      code_challenge_method: 'S256',
      state: params.state,
      redirect_uri: params.redirectUri,
      access_id: params.accessId,
    }),
    signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
  });
  if (response.status === 404 || response.status === 405) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`PAR request failed (${response.status})`);
  }
  const out = (await response.json()) as { request_uri?: string };
  const requestUri = out.request_uri?.trim();
  if (!requestUri) {
    throw new Error('PAR response did not include request_uri');
  }
  return requestUri;
}

/**
 * Exchanges the callback's one-time auth code for a token through the
 * gateway's `/api/exchange-auth-code`, like the CLI's `ExchangeAuthCodeViaGateway`.
 */
export async function exchangeAuthCode(
  authBaseUrl: string,
  authCode: string,
  pkce?: { codeVerifier: string; redirectUri: string },
): Promise<BrowserAuthResult> {
  const base = authBaseUrl.replace(/\/+$/, '');
  const payload = pkce
    ? {
        auth_code: authCode,
        code_verifier: pkce.codeVerifier,
        redirect_uri: pkce.redirectUri,
      }
    : { auth_code: authCode };
  const response = await fetch(`${base}/api/exchange-auth-code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Auth code exchange failed (${response.status})`);
  }
  const out = (await response.json()) as { token?: string; expires_at?: number };
  const token = out.token?.trim();
  if (!token || !out.expires_at) {
    throw new Error('Auth code exchange did not return a token');
  }
  return { token, expiration: String(out.expires_at * 1000) };
}

export async function startCallbackServer(
  port: number,
  authBaseUrl: string,
  options?: CallbackServerOptions,
): Promise<CallbackServer> {
  const expectedState = options?.expectedState;
  const codeVerifier = options?.codeVerifier;
  let legacyFallback = !(expectedState && codeVerifier);
  let handled = false;
  let expectedHost = '';
  let redirectUri = '';

  let resolveAuth!: (value: BrowserAuthResult) => void;
  let rejectAuth!: (reason: Error) => void;
  const waitForAuth = new Promise<BrowserAuthResult>((resolve, reject) => {
    resolveAuth = resolve;
    rejectAuth = reject;
  });

  const server: Server = createServer(
    { maxHeaderSize: CALLBACK_MAX_HEADER_BYTES },
    (req, res) => {
      const reqPath = req.url?.split('?')[0];
      if (!req.url || reqPath !== '/') {
        res.writeHead(404, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      if (handled) {
        res.writeHead(410, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      // Defeat DNS rebinding: Host must match the exact bound loopback authority.
      if (req.headers.host !== expectedHost) {
        writeErrorPage(res, 'Invalid host');
        return;
      }

      const url = new URL(req.url, `http://${expectedHost}`);

      if (!legacyFallback && expectedState && codeVerifier) {
        if (req.method !== 'POST') {
          res.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        // auth_code/state must come from the POST body only, never the URL query.
        if (url.searchParams.has('auth_code')) {
          writeErrorPage(res, 'Invalid request');
          return;
        }

        readFormBody(req, MAX_FORM_BODY_BYTES).then(
          (form) => {
            if (handled) {
              res.writeHead(410, { 'Cache-Control': 'no-store' });
              res.end();
              return;
            }
            const postedState = form.get('state') ?? '';
            if (!postedState || !safeEqual(postedState, expectedState)) {
              writeErrorPage(res, 'Invalid state');
              return;
            }

            handled = true;

            const error = form.get('error');
            if (error) {
              writeErrorPage(res, error);
              rejectAuth(new Error(`Authentication failed: ${error}`));
              return;
            }

            const authCode = form.get('auth_code');
            if (!authCode) {
              writeErrorPage(res, 'Invalid request');
              rejectAuth(new Error('Authentication callback did not include auth_code'));
              return;
            }

            exchangeAuthCode(authBaseUrl, authCode, {
              codeVerifier,
              redirectUri,
            }).then(
              (result) => {
                writeSuccessPage(res);
                resolveAuth(result);
              },
              (err: unknown) => {
                const message = err instanceof Error ? err.message : String(err);
                writeErrorPage(res, 'Invalid auth code');
                rejectAuth(new Error(message));
              },
            );
          },
          (err: unknown) => {
            if (err instanceof BodyTooLargeError) {
              res.writeHead(413, { 'Cache-Control': 'no-store' });
              res.end();
              return;
            }
            writeErrorPage(res, 'Invalid request');
          },
        );
        return;
      }

      // Legacy GET callback fallback for older Gateways without /api/auth/par.
      if (req.method !== 'GET') {
        res.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      handled = true;

      const error = url.searchParams.get('error');
      if (error) {
        writeErrorPage(res, error);
        rejectAuth(new Error(`Authentication failed: ${error}`));
        return;
      }

      const authCode = url.searchParams.get('auth_code');
      if (authCode) {
        exchangeAuthCode(authBaseUrl, authCode).then(
          (result) => {
            writeSuccessPage(res);
            resolveAuth(result);
          },
          (err: unknown) => {
            const message = err instanceof Error ? err.message : String(err);
            writeErrorPage(res, 'Invalid auth code');
            rejectAuth(new Error(message));
          },
        );
        return;
      }

      const creds = url.searchParams.get('creds');
      if (!creds) {
        writeErrorPage(res, 'Missing credentials in callback');
        rejectAuth(new Error('Authentication callback did not include credentials'));
        return;
      }

      try {
        const result = parseCredsParam(creds);
        writeSuccessPage(res);
        resolveAuth(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        writeErrorPage(res, message);
        rejectAuth(new Error(message));
      }
    },
  );

  // Wait for listen() to succeed or fail BEFORE returning so an EADDRINUSE error
  // aborts authentication before any browser is opened.
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });

  server.on('error', (err) => {
    rejectAuth(err);
  });

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;
  expectedHost = `127.0.0.1:${boundPort}`;
  redirectUri = `http://${expectedHost}/`;

  return {
    port: boundPort,
    redirectUri,
    waitForAuth,
    allowLegacyFallback: () => {
      legacyFallback = true;
    },
    close: () => {
      server.close();
      server.closeAllConnections?.();
    },
  };
}

export async function authenticateWithBrowser(
  options: BrowserAuthOptions,
): Promise<BrowserAuthResult> {
  const accessId = options.accessId.trim();
  if (!accessId) {
    throw new Error('Access ID is required for SAML/OIDC authentication');
  }
  validateBrowserUrl(options.authBaseUrl);

  const pkce = generatePkce();
  const state = generateState();
  const port = options.port ?? 0;

  // Bind the loopback listener first; if binding fails (e.g. EADDRINUSE), abort
  // immediately without opening the browser or sending the user to another listener.
  const callback = await startCallbackServer(port, options.authBaseUrl, {
    expectedState: state,
    codeVerifier: pkce.codeVerifier,
  });

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  try {
    const requestUri = await pushAuthorizationRequest(options.authBaseUrl, {
      accessId,
      redirectUri: callback.redirectUri,
      codeChallenge: pkce.codeChallenge,
      state,
    });
    if (!requestUri) {
      callback.allowLegacyFallback();
    }

    const authUrl = validateBrowserUrl(
      buildAuthUrl(
        options.authBaseUrl,
        options.accessType,
        accessId,
        callback.redirectUri,
        requestUri ?? undefined,
      ),
    );

    process.stderr.write(
      `[akeyless-claude-mcp] Opening browser for ${options.accessType.toUpperCase()} login...\n`,
    );
    process.stderr.write(`[akeyless-claude-mcp] ${authUrl}\n`);

    try {
      await openBrowser(authUrl);
    } catch {
      process.stderr.write(
        '[akeyless-claude-mcp] Could not open a browser automatically. Open the URL above manually.\n',
      );
    }

    const timeout = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(
        () => reject(new Error(`${options.accessType} authentication timed out after 2 minutes`)),
        AUTH_TIMEOUT_MS,
      );
    });

    return await Promise.race([callback.waitForAuth, timeout]);
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
    callback.close();
  }
}
