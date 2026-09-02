/**
 * Resolves `OXIDE_RESOLVER_*_SECRET_ID` indirections: fetches each named Secrets Manager secret and sets the plain env
 * var before config loads. Lambda env then carries only secret names — values there would be readable via
 * `GetFunctionConfiguration` — and rotation needs no redeploy.
 */
const SECRET_ENV_VARS = ['OXIDE_RESOLVER_PRIVATE_KEY', 'OXIDE_RESOLVER_DB_URL', 'OXIDE_RESOLVER_REDIS_URL'] as const;

export async function loadAwsSecrets(): Promise<void> {
  const pending = SECRET_ENV_VARS.filter(name => process.env[`${name}_SECRET_ID`]);
  if (pending.length === 0) {
    return;
  }
  // Lazy import so non-AWS deployments never load the SDK.
  const { GetSecretValueCommand, SecretsManagerClient } = await import('@aws-sdk/client-secrets-manager');
  const client = new SecretsManagerClient({});
  await Promise.all(
    pending.map(async name => {
      const secretId = process.env[`${name}_SECRET_ID`]!;
      const res = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
      if (!res.SecretString) {
        throw new Error(`secret ${secretId} (for ${name}) has no string value`);
      }
      process.env[name] = res.SecretString;
    }),
  );
  client.destroy();
}
