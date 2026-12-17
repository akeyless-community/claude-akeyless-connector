import { AkeylessClient } from './client';

jest.mock('./auth', () => ({
  authenticate: jest.fn(async () => ({
    token: 't-FAKE-LAB-MARKER-TOKEN-99999999999999',
    expiresAtMs: Date.now() + 60 * 60 * 1000,
  })),
}));

const FAKE_TOKEN = 't-FAKE-LAB-MARKER-TOKEN-99999999999999';

describe('AkeylessClient.listAraSecretsDetailed: token redaction', () => {
  it('does not leak the session token in diagnostics when no ARA secrets match', async () => {
    const client = new AkeylessClient({
      gatewayInputUrl: 'http://127.0.0.1:8000',
      accessId: 'p-test',
      accessKey: 'test-key',
    });
    const listItems = jest.fn(async () => ({ items: [] }));
    (client as unknown as { api: { listItems: typeof listItems } }).api = { listItems };

    const result = await client.listAraSecretsDetailed('/no-such-folder');

    // The real token must still be sent to the API...
    expect(listItems).toHaveBeenCalled();
    expect(JSON.stringify(listItems.mock.calls)).toContain(FAKE_TOKEN);

    // ...but never returned to the caller / model context.
    expect(result.secrets).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(FAKE_TOKEN);
    expect(result.diagnostics?.list_items_request.token).toBeUndefined();
    expect(result.diagnostics?.list_items_request).toMatchObject({
      path: '/no-such-folder',
      'ara-only': true,
      filter: '',
      'advanced-filter': '',
    });
    expect(result.diagnostics?.list_items_request.type).toBeDefined();
  });
});
