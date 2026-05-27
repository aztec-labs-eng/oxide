import { execFileSync } from 'node:child_process';

/** The minimal credential shape the AWS SDK v3 `credentials` option accepts from a provider. */
export interface ResolvedCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: Date;
}

export type CredentialProvider = () => Promise<ResolvedCredentials>;

let cached: CredentialProvider | undefined;

/**
 * One credential source for every AWS SDK client in the deploy: resolve credentials by shelling to
 * `aws configure export-credentials`. Returning the `expiration` lets the SDK re-invoke the provider
 * when the creds near expiry — and because the CLI auto-refreshes the underlying SSO/role session,
 * a long deploy (which can outlive a single 1-hour role-credential window) keeps working without the
 * SDK doing its own SSO resolution (which returns `ExpiredToken` against the CLI's token cache).
 *
 * Works the same in CI, where the credential chain is OIDC-provided env vars: `export-credentials`
 * just hands those back. The provider is shared so the SDK's per-client credential caches all refresh
 * off the same source.
 */
function resolveOnce(): ResolvedCredentials {
  const raw = execFileSync('aws', ['configure', 'export-credentials', '--format', 'process'], { encoding: 'utf8' });
  const out = JSON.parse(raw) as {
    AccessKeyId?: string;
    SecretAccessKey?: string;
    SessionToken?: string;
    Expiration?: string;
  };
  if (!out.AccessKeyId || !out.SecretAccessKey) {
    throw new Error('`aws configure export-credentials` returned no credentials (refresh your SSO session?).');
  }
  return {
    accessKeyId: out.AccessKeyId,
    secretAccessKey: out.SecretAccessKey,
    sessionToken: out.SessionToken,
    expiration: out.Expiration ? new Date(out.Expiration) : undefined,
  };
}

export function cliCredentialProvider(): CredentialProvider {
  // Run the (synchronous) CLI exec inside a microtask so a failure surfaces as a rejected promise.
  cached ??= () => Promise.resolve().then(resolveOnce);
  return cached;
}
