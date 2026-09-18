import { GetSecretValueCommand, type SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, type SSMClient } from '@aws-sdk/client-ssm';

export interface RuntimeSecret {
  service: 'secrets-manager' | 'ssm';
  name: string;
  version: string;
  jsonField?: string;
  accountSalt?: string;
}

export interface RuntimeInputs {
  schema: 1;
  environment: string;
  version: string;
  values: Record<string, string>;
  secrets: Record<string, RuntimeSecret>;
}

export function parseRuntimeInputs(raw: string, environment: string, version: string): RuntimeInputs {
  const object = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
  const value: unknown = JSON.parse(raw);
  if (
    !object(value) ||
    value.schema !== 1 ||
    value.environment !== environment ||
    value.version !== version ||
    Object.keys(value).some(key => !['schema', 'environment', 'version', 'values', 'secrets'].includes(key)) ||
    !object(value.values) ||
    !object(value.secrets)
  ) {
    throw new Error('The desired runtime configuration has a different scope or schema.');
  }
  const prefix = `/oxide/${environment}/`;
  const inScope = (key: string) =>
    [prefix + `versions/${version}/`, prefix + 'l1/', `oxide/${environment}/`].some(
      allowed => key.startsWith(allowed) && /^[a-z0-9-]+$/.test(key.slice(allowed.length)),
    );
  if (Object.entries(value.values).some(([key, item]) => !inScope(key) || typeof item !== 'string')) {
    throw new Error('Desired runtime values must be strings in this environment and version.');
  }
  for (const [key, secret] of Object.entries(value.secrets)) {
    if (
      !inScope(key) ||
      Object.hasOwn(value.values, key) ||
      !object(secret) ||
      Object.keys(secret).some(key => !['service', 'name', 'version', 'jsonField', 'accountSalt'].includes(key)) ||
      !['secrets-manager', 'ssm'].includes(String(secret.service)) ||
      typeof secret.name !== 'string' ||
      !secret.name ||
      typeof secret.version !== 'string' ||
      !secret.version ||
      (secret.service === 'ssm' && !/^[1-9][0-9]*$/.test(secret.version)) ||
      (secret.jsonField !== undefined && (typeof secret.jsonField !== 'string' || !secret.jsonField)) ||
      (secret.accountSalt !== undefined &&
        (typeof secret.accountSalt !== 'string' || !/^0x[0-9a-f]{64}$/.test(secret.accountSalt)))
    ) {
      throw new Error('The desired runtime configuration has an invalid secret reference.');
    }
  }
  return value as unknown as RuntimeInputs;
}

export async function runtimeValue(
  inputs: RuntimeInputs | undefined,
  key: string,
  clients: { ssm: Pick<SSMClient, 'send'>; secrets: Pick<SecretsManagerClient, 'send'> },
): Promise<string | undefined> {
  if (!inputs) {
    return undefined;
  }
  if (Object.hasOwn(inputs.values, key)) {
    return inputs.values[key];
  }
  const ref = inputs.secrets[key];
  if (!ref) {
    return undefined;
  }
  let value: string | undefined;
  if (ref.service === 'secrets-manager') {
    const response = await clients.secrets.send(
      new GetSecretValueCommand({ SecretId: ref.name, VersionId: ref.version }),
    );
    if (response.VersionId !== ref.version) {
      throw new Error(`Runtime secret ${ref.name} returned a different version.`);
    }
    value = response.SecretString;
  } else {
    const response = await clients.ssm.send(
      new GetParameterCommand({ Name: `${ref.name}:${ref.version}`, WithDecryption: true }),
    );
    if (String(response.Parameter?.Version) !== ref.version) {
      throw new Error(`Runtime secret ${ref.name} returned a different version.`);
    }
    value = response.Parameter?.Value;
  }
  if (!value) {
    throw new Error(`Runtime secret ${ref.name} is empty.`);
  }
  if (ref.jsonField) {
    let parsed;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error(`Runtime secret ${ref.name} is not valid JSON.`);
    }
    value =
      parsed && typeof parsed === 'object' && Object.hasOwn(parsed, ref.jsonField) ? parsed[ref.jsonField] : undefined;
    if (typeof value !== 'string' || !value) {
      throw new Error(`Runtime secret ${ref.name} has no string field ${ref.jsonField}.`);
    }
  }
  return ref.accountSalt ? JSON.stringify({ secret: value, salt: ref.accountSalt }) : value;
}
