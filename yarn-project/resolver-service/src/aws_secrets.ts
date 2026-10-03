const SECRET_ENV_VARS = [
  "OXIDE_RESOLVER_PRIVATE_KEY",
  "OXIDE_RESOLVER_DB_URL",
  "OXIDE_RESOLVER_REDIS_URL",
  "OXIDE_RESOLVER_L1_RPC_URL",
  "OXIDE_RESOLVER_AZTEC_NODE_API_KEY",
  "OXIDE_RESOLVER_L2_ACCOUNT_SECRET",
  "OXIDE_RESOLVER_L2_ACCOUNT_SALT",
] as const;

const PARAMETER_ENV_VARS = [
  "OXIDE_RESOLVER_AZTEC_NODE_URL",
  "OXIDE_RESOLVER_SDN_URL",
] as const;

export async function loadAwsSecrets(): Promise<void> {
  const pending = SECRET_ENV_VARS.filter(
    (name) => process.env[`${name}_SECRET_ID`],
  );
  const parameters = PARAMETER_ENV_VARS.filter(
    (name) => process.env[`${name}_SSM_PARAMETER`],
  );
  if (pending.length === 0 && parameters.length === 0) {
    return;
  }
  if (pending.length) {
    // Lazy imports keep local deployments independent of AWS credentials.
    const { GetSecretValueCommand, SecretsManagerClient } =
      await import("@aws-sdk/client-secrets-manager");
    const client = new SecretsManagerClient({});
    try {
      for (const name of pending) {
        const secretId = process.env[`${name}_SECRET_ID`]!;
        const version = process.env[`${name}_SECRET_VERSION_ID`];
        const res = await client.send(
          new GetSecretValueCommand({
            SecretId: secretId,
            ...(version ? { VersionId: version } : {}),
          }),
        );
        if (version && res.VersionId !== version) {
          throw new Error(`secret ${secretId} returned a different version`);
        }
        if (!res.SecretString) {
          throw new Error(`secret ${secretId} (for ${name}) has no string value`);
        }
        const field = process.env[`${name}_SECRET_JSON_FIELD`];
        let value = res.SecretString;
        if (field) {
          try {
            value = JSON.parse(value)[field];
          } catch {
            throw new Error(`secret ${secretId} is not valid JSON`);
          }
          if (typeof value !== "string" || !value) {
            throw new Error(`secret ${secretId} has no string field ${field}`);
          }
        }
        process.env[name] = value;
      }
    } finally {
      client.destroy();
    }
  }
  if (parameters.length) {
    const { GetParameterCommand, SSMClient } = await import("@aws-sdk/client-ssm");
    const client = new SSMClient({});
    try {
      for (const name of parameters) {
        const path = process.env[`${name}_SSM_PARAMETER`]!;
        const response = await client.send(new GetParameterCommand({ Name: path }));
        if (response.Parameter?.Type !== "String" || !response.Parameter.Value) {
          throw new Error(`parameter ${path} (for ${name}) is not a nonempty SSM String`);
        }
        process.env[name] = response.Parameter.Value;
      }
    } finally {
      client.destroy();
    }
  }
}
