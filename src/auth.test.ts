import type * as akeyless from 'akeyless';
import { authenticate } from './auth';
import type { AkeylessConfig } from './types';

jest.mock('akeyless-cloud-id', () => ({
  // akeyless-cloud-id v2 is Promise-based and ignores callbacks. The mock mirrors
  // that: it never invokes a callback, so a callback-style caller would hang
  // (and fail via the jest timeout) instead of silently passing.
  getCloudId: jest.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const cloudIdMock = jest.requireMock('akeyless-cloud-id').getCloudId as jest.Mock;

function makeApi(token = 'api-token'): { api: akeyless.V2Api; auth: jest.Mock } {
  const auth = jest.fn().mockResolvedValue({ token });
  return { api: { auth } as unknown as akeyless.V2Api, auth };
}

function baseConfig(overrides: Partial<AkeylessConfig>): AkeylessConfig {
  return {
    gatewayUrl: 'https://gw:8000/api/v2',
    araGatewayUrl: 'https://gw:8000',
    agentId: 'claude-desktop',
    mcpId: 'mcp-1',
    accessType: 'access_key',
    tokenExpiryMarginMs: 1000,
    ...overrides,
  };
}

describe('authenticate: cloud access types (akeyless-cloud-id v2, Promise API)', () => {
  beforeEach(() => {
    cloudIdMock.mockReset();
  });

  it.each(['aws_iam', 'azure_ad', 'gcp'] as const)(
    '%s: awaits the Promise-based getCloudId and sends the cloud-id to auth',
    async (accessType) => {
      cloudIdMock.mockResolvedValue(`  cloud-id-for-${accessType}  `);
      const { api, auth } = makeApi('tok-' + accessType);

      const session = await authenticate(
        api,
        baseConfig({ accessType, accessId: 'p-abc123', cloudProvider: accessType }),
      );

      // Exactly one argument: the provider. No callback (v2 ignores it).
      expect(cloudIdMock).toHaveBeenCalledTimes(1);
      expect(cloudIdMock).toHaveBeenCalledWith(accessType);
      expect(auth).toHaveBeenCalledTimes(1);
      expect(auth.mock.calls[0][0]).toMatchObject({
        'access-id': 'p-abc123',
        'access-type': accessType,
        'cloud-id': `cloud-id-for-${accessType}`,
      });
      expect(session.token).toBe('tok-' + accessType);
    },
  );

  it('uses an explicit cloudId without calling akeyless-cloud-id', async () => {
    const { api, auth } = makeApi();

    await authenticate(
      api,
      baseConfig({ accessType: 'aws_iam', accessId: 'p-abc123', cloudId: '  explicit-id ' }),
    );

    expect(cloudIdMock).not.toHaveBeenCalled();
    expect(auth.mock.calls[0][0]).toMatchObject({ 'cloud-id': 'explicit-id' });
  });

  it('rejects with a clear error when akeyless-cloud-id resolves an empty cloud ID', async () => {
    cloudIdMock.mockResolvedValue('   ');
    const { api, auth } = makeApi();

    await expect(
      authenticate(api, baseConfig({ accessType: 'gcp', accessId: 'p-abc123' })),
    ).rejects.toThrow('empty cloud ID for provider "gcp"');
    expect(auth).not.toHaveBeenCalled();
  });

  it('propagates akeyless-cloud-id rejections (e.g. no cloud credentials available)', async () => {
    cloudIdMock.mockRejectedValue(new Error('Could not load credentials from any providers'));
    const { api, auth } = makeApi();

    await expect(
      authenticate(api, baseConfig({ accessType: 'aws_iam', accessId: 'p-abc123' })),
    ).rejects.toThrow('Could not load credentials from any providers');
    expect(auth).not.toHaveBeenCalled();
  });

  it('does not hang when the library never invokes a callback (v1-style callers would)', async () => {
    cloudIdMock.mockImplementation(() => Promise.resolve('cid'));
    const { api } = makeApi();

    let timer: NodeJS.Timeout | undefined;
    const result = await Promise.race([
      authenticate(api, baseConfig({ accessType: 'azure_ad', accessId: 'p-abc123' })).then(() => 'done'),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve('hung'), 1000);
      }),
    ]).finally(() => clearTimeout(timer));

    expect(result).toBe('done');
  });
});

describe('authenticate: other access types are unaffected by the cloud-id migration', () => {
  it('access_key authenticates without touching akeyless-cloud-id', async () => {
    cloudIdMock.mockReset();
    const { api, auth } = makeApi('ak-token');

    const session = await authenticate(
      api,
      baseConfig({ accessType: 'access_key', accessId: 'p-abc123', accessKey: 'secret-key' }),
    );

    expect(cloudIdMock).not.toHaveBeenCalled();
    expect(auth.mock.calls[0][0]).toMatchObject({ 'access-id': 'p-abc123', 'access-type': 'access_key' });
    expect(session.token).toBe('ak-token');
  });
});

describe('akeyless-cloud-id installed module contract (real module, offline)', () => {
  const real = jest.requireActual('akeyless-cloud-id') as {
    getCloudId: (provider: string, param?: string) => Promise<string>;
  };

  it('getCloudId returns a Promise (v2 API), not callback-style', async () => {
    const result = real.getCloudId('access_key');
    expect(typeof (result as unknown as { then?: unknown }).then).toBe('function');
    await expect(result).resolves.toBe('');
  });

  it('rejects unknown providers through the Promise', async () => {
    await expect(real.getCloudId('nope')).rejects.toThrow('Invalid access type');
  });
});
