declare module 'akeyless' {
  export class ApiClient {
    basePath: string;
    defaultHeaders: Record<string, string>;
  }

  export class V2Api {
    constructor(client: ApiClient);
    auth(body: unknown): Promise<{
      token?: string;
      expiration?: string;
      creds?: Record<string, unknown>;
    }>;
    listItems(body: unknown): Promise<{ items?: Array<Record<string, unknown>> }>;
  }

  export const Auth: {
    constructFromObject: (obj: Record<string, unknown>) => unknown;
  };
  export const ListItems: {
    constructFromObject: (obj: Record<string, unknown>) => unknown;
  };
}

declare module 'akeyless-cloud-id' {
  /**
   * v2 API: Promise-based. Resolves to a base64 cloud-id (empty string for
   * `access_key`). `param` is an optional provider parameter (Azure object id /
   * GCP audience). Any callback argument is ignored by the library.
   */
  export function getCloudId(
    provider: 'aws_iam' | 'azure_ad' | 'gcp' | 'access_key' | (string & {}),
    param?: string,
  ): Promise<string>;
}
