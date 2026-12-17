import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import {
  buildAuthUrl,
  exchangeAuthCode,
  generatePkce,
  generateState,
  pushAuthorizationRequest,
  startCallbackServer,
  validateBrowserUrl,
} from './browser-auth';

describe('PKCE and state generation', () => {
  it('generates a 43-char base64url S256 PKCE pair and state', () => {
    const { codeVerifier, codeChallenge } = generatePkce();
    const state = generateState();

    expect(codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(createHash('sha256').update(codeVerifier).digest('base64url')).toBe(codeChallenge);
  });
});

describe('validateBrowserUrl', () => {
  it('allows https and loopback http, rejects remote http and file schemes', () => {
    expect(validateBrowserUrl('https://gw.example.com/api/oidc-login')).toBe(
      'https://gw.example.com/api/oidc-login',
    );
    expect(validateBrowserUrl('http://127.0.0.1:8000/api/oidc-login')).toBe(
      'http://127.0.0.1:8000/api/oidc-login',
    );
    expect(validateBrowserUrl('http://localhost:8000/api/oidc-login')).toBe(
      'http://localhost:8000/api/oidc-login',
    );
    expect(() => validateBrowserUrl('http://evil.example.com/login')).toThrow('non-HTTPS');
    expect(() => validateBrowserUrl('file:///etc/passwd')).toThrow('non-HTTPS');
  });
});

describe('buildAuthUrl', () => {
  it('builds a PAR form_post login URL when request_uri is provided', () => {
    const url = buildAuthUrl(
      'https://gw.example.com:8000',
      'oidc',
      'p-abc123',
      'http://127.0.0.1:54321/',
      'urn:akeyless:par:abc123',
    );

    expect(url).toBe(
      'https://gw.example.com:8000/api/oidc-login?access_id=p-abc123&is_use_short_token=true&response_mode=form_post&request_uri=urn%3Aakeyless%3Apar%3Aabc123&product=ara',
    );
  });

  it('builds a legacy auth_code gateway SAML login URL when request_uri is omitted', () => {
    const url = buildAuthUrl(
      'https://gw.example.com:8000',
      'saml',
      'p-abc123',
      'http://127.0.0.1:11136/',
    );

    expect(url).toBe(
      'https://gw.example.com:8000/api/saml-login?access_id=p-abc123&redirect_uri=http%3A%2F%2F127.0.0.1%3A11136%2F&is_use_short_token=true&response_mode=auth_code&product=ara',
    );
  });
});

describe('pushAuthorizationRequest', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('posts PAR parameters to /api/auth/par and returns request_uri', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ request_uri: 'urn:akeyless:par:xyz', expires_in: 300 }), {
        status: 201,
      }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    const uri = await pushAuthorizationRequest('https://gw.example.com:8000/', {
      accessId: 'p-abc',
      redirectUri: 'http://127.0.0.1:50000/',
      codeChallenge: 'c'.repeat(43),
      state: 's'.repeat(43),
    });

    expect(uri).toBe('urn:akeyless:par:xyz');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://gw.example.com:8000/api/auth/par',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          code_challenge: 'c'.repeat(43),
          code_challenge_method: 'S256',
          state: 's'.repeat(43),
          redirect_uri: 'http://127.0.0.1:50000/',
          access_id: 'p-abc',
        }),
      }),
    );
  });

  it('returns null on 404/405 for older gateways without PAR', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(new Response('not found', { status: 404 })) as unknown as typeof fetch;
    await expect(
      pushAuthorizationRequest('https://gw.example.com:8000', {
        accessId: 'p-abc',
        redirectUri: 'http://127.0.0.1:50000/',
        codeChallenge: 'c'.repeat(43),
        state: 's'.repeat(43),
      }),
    ).resolves.toBeNull();
  });

  it('throws on non-404/405 PAR errors instead of silently downgrading', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(new Response('bad request', { status: 400 })) as unknown as typeof fetch;
    await expect(
      pushAuthorizationRequest('https://gw.example.com:8000', {
        accessId: 'p-abc',
        redirectUri: 'http://127.0.0.1:50000/',
        codeChallenge: 'c'.repeat(43),
        state: 's'.repeat(43),
      }),
    ).rejects.toThrow('PAR request failed (400)');
  });
});

describe('exchangeAuthCode', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('posts auth_code with PKCE code_verifier and redirect_uri when provided', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ token: 't-short', expires_at: 1_900_000_000 }), { status: 200 }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await exchangeAuthCode('https://gw.example.com:8000/', 'code-1', {
      codeVerifier: 'v'.repeat(43),
      redirectUri: 'http://127.0.0.1:54321/',
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://gw.example.com:8000/api/exchange-auth-code',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          auth_code: 'code-1',
          code_verifier: 'v'.repeat(43),
          redirect_uri: 'http://127.0.0.1:54321/',
        }),
      }),
    );
    expect(result).toEqual({ token: 't-short', expiration: '1900000000000' });
  });

  it('fails on a rejected code', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(new Response('{}', { status: 401 })) as unknown as typeof fetch;

    await expect(exchangeAuthCode('https://gw.example.com:8000', 'bad')).rejects.toThrow(
      'Auth code exchange failed (401)',
    );
  });
});

describe('startCallbackServer', () => {
  it('binds an ephemeral port and rejects cleanly on EADDRINUSE without unhandled error', async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const takenPort = (blocker.address() as { port: number }).port;
    try {
      await expect(
        startCallbackServer(takenPort, 'https://gw.example.com:8000'),
      ).rejects.toMatchObject({ code: 'EADDRINUSE' });
    } finally {
      blocker.close();
    }
  });

  it('enforces POST-only, state verification, PKCE exchange, and single-use in form_post mode', async () => {
    const realFetch = global.fetch;
    const exchange = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ token: 't-pkce', expires_at: 1_900_000_000 }), { status: 200 }),
    );
    global.fetch = ((input: string | URL | Request, init?: RequestInit) =>
      String(input).includes('/api/exchange-auth-code')
        ? exchange(input, init)
        : realFetch(input, init)) as typeof fetch;

    const { codeVerifier } = generatePkce();
    const state = generateState();
    const callback = await startCallbackServer(0, 'https://gw.example.com:8000', {
      expectedState: state,
      codeVerifier,
    });
    try {
      expect(callback.port).toBeGreaterThan(0);
      expect(callback.redirectUri).toBe(`http://127.0.0.1:${callback.port}/`);

      // GET is rejected with 405
      const getResp = await realFetch(`${callback.redirectUri}?auth_code=stolen`);
      expect(getResp.status).toBe(405);
      expect(getResp.headers.get('allow')).toBe('POST');

      // POST with wrong state is rejected with 400 and does NOT abort the login
      const badStateResp = await realFetch(callback.redirectUri, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ auth_code: 'attacker-code', state: 'wrong-state' }),
      });
      expect(badStateResp.status).toBe(400);
      expect(badStateResp.headers.get('cache-control')).toBe('no-store');
      expect(exchange).not.toHaveBeenCalled();

      // POST with auth_code in query string is rejected
      const queryCodeResp = await realFetch(`${callback.redirectUri}?auth_code=leak`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ auth_code: 'code-1', state }),
      });
      expect(queryCodeResp.status).toBe(400);
      expect(exchange).not.toHaveBeenCalled();

      // Valid POST with matching state exchanges with PKCE code_verifier + redirect_uri
      const okResp = await realFetch(callback.redirectUri, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ auth_code: 'code-1', state }),
      });
      expect(okResp.status).toBe(200);
      expect(okResp.headers.get('cache-control')).toBe('no-store');
      await expect(callback.waitForAuth).resolves.toEqual({
        token: 't-pkce',
        expiration: '1900000000000',
      });
      expect(exchange).toHaveBeenCalledWith(
        'https://gw.example.com:8000/api/exchange-auth-code',
        expect.objectContaining({
          body: JSON.stringify({
            auth_code: 'code-1',
            code_verifier: codeVerifier,
            redirect_uri: callback.redirectUri,
          }),
        }),
      );

      // Single-use: subsequent requests get 410 Gone
      const replayResp = await realFetch(callback.redirectUri, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ auth_code: 'code-2', state }),
      });
      expect(replayResp.status).toBe(410);
    } finally {
      callback.close();
      global.fetch = realFetch;
    }
  });

  it('HTML-escapes error messages in callback responses', async () => {
    const { codeVerifier } = generatePkce();
    const state = generateState();
    const callback = await startCallbackServer(0, 'https://gw.example.com:8000', {
      expectedState: state,
      codeVerifier,
    });
    // Attach rejection handler immediately so Node does not emit unhandledRejection.
    const authOutcome = callback.waitForAuth.catch((err: Error) => err);
    try {
      const resp = await fetch(callback.redirectUri, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ error: '<script>alert(1)</script>', state }),
      });
      const body = await resp.text();
      expect(resp.status).toBe(400);
      expect(body).not.toContain('<script>');
      expect(body).toContain('&lt;script&gt;');
      const err = await authOutcome;
      expect(err).toBeInstanceOf(Error);
    } finally {
      callback.close();
    }
  });

  it('accepts a legacy creds callback larger than the Node 16 KB header default', async () => {
    const callback = await startCallbackServer(0, 'https://gw.example.com:8000');
    try {
      const creds = JSON.stringify({ token: 't-big', creds: { blob: 'x'.repeat(40 * 1024) } });
      const response = await fetch(`${callback.redirectUri}?creds=${encodeURIComponent(creds)}`);

      expect(response.status).toBe(200);
      await expect(callback.waitForAuth).resolves.toMatchObject({ token: 't-big' });
    } finally {
      callback.close();
    }
  });

  it('exchanges a legacy auth_code callback through the gateway', async () => {
    const realFetch = global.fetch;
    const exchange = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ token: 't-code', expires_at: 1_900_000_000 }), { status: 200 }),
    );
    global.fetch = ((input: string | URL | Request, init?: RequestInit) =>
      String(input).includes('/api/exchange-auth-code')
        ? exchange(input, init)
        : realFetch(input, init)) as typeof fetch;

    const callback = await startCallbackServer(0, 'https://gw.example.com:8000');
    try {
      const response = await realFetch(`${callback.redirectUri}?auth_code=code-1`);

      expect(response.status).toBe(200);
      await expect(callback.waitForAuth).resolves.toEqual({
        token: 't-code',
        expiration: '1900000000000',
      });
      expect(exchange).toHaveBeenCalledTimes(1);
    } finally {
      callback.close();
      global.fetch = realFetch;
    }
  });
});
