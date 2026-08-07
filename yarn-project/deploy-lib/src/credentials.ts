import { execFileSync } from 'node:child_process';

/** The minimal credential shape the AWS SDK v3 `credentials` option accepts from a provider. */
export interface ResolvedCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: Date;
}

export type CredentialProvider = () => Promise<ResolvedCredentials>;

const cached = new Map<string, CredentialProvider>();

/**
 * One credential source for every AWS SDK client in the deploy: resolve credentials by shelling to
 * `aws configure export-credentials`. Returning the `expiration` lets the SDK re-invoke the provider
 * when the creds near expiry — and because the CLI auto-refreshes the underlying SSO/role session,
 * a long deploy (which can outlive a single 1-hour role-credential window) keeps working without the
 * SDK doing its own SSO resolution (which returns `ExpiredToken` against the CLI's token cache).
 *
 * Works the same in CI, where the credential chain is OIDC-provided env vars: `export-credentials`
 * just hands those back. The provider is shared per profile so the SDK's per-client credential
 * caches all refresh off the same source. Passing `profile` resolves a named AWS profile instead of
 * the ambient chain — how the import subcommand reads a source deployment env in another account.
 */
function resolveOnce(profile?: string): ResolvedCredentials {
  const cliArgs = ['configure', 'export-credentials', '--format', 'process'];
  if (profile) {
    cliArgs.push('--profile', profile);
  }
  const raw = execFileSync('aws', cliArgs, { encoding: 'utf8' });
  const out = JSON.parse(raw) as {
    AccessKeyId?: string;
    SecretAccessKey?: string;
    SessionToken?: string;
    Expiration?: string;
  };
  if (!out.AccessKeyId || !out.SecretAccessKey) {
    throw new Error(
      `\`aws configure export-credentials${profile ? ` --profile ${profile}` : ''}\` returned no credentials ` +
        '(refresh your SSO session?).',
    );
  }
  return {
    accessKeyId: out.AccessKeyId,
    secretAccessKey: out.SecretAccessKey,
    sessionToken: out.SessionToken,
    expiration: out.Expiration ? new Date(out.Expiration) : undefined,
  };
}

/** Lambda has no aws CLI; the runtime injects role credentials as env vars the SDK reads natively. */
const lambdaEnvProvider: CredentialProvider = () =>
  Promise.resolve({
    accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
    sessionToken: process.env.AWS_SESSION_TOKEN,
  });

export function cliCredentialProvider(profile?: string): CredentialProvider {
  if (process.env.AWS_LAMBDA_FUNCTION_NAME) {
    return lambdaEnvProvider;
  }
  const key = profile ?? '';
  let provider = cached.get(key);
  if (!provider) {
    // Run the (synchronous) CLI exec inside a microtask so a failure surfaces as a rejected promise.
    provider = () => Promise.resolve().then(() => resolveOnce(profile));
    cached.set(key, provider);
  }
  return provider;
}
