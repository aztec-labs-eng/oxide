import { Fr } from '@aztec-labs/aztec.js/fields';

import { GetSecretValueCommand, type SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, type SSMClient } from '@aws-sdk/client-ssm';

import type { SecretRef } from './spec.js';

export type SecretIdentity = {
  service: SecretRef['service'];
  name: string;
  version: string;
  jsonField?: string;
};

export class ResolvedSecret {
  readonly #value: string;

  constructor(
    readonly identity: SecretIdentity,
    value: string,
  ) {
    this.#value = value;
  }

  value(): string {
    return this.#value;
  }

  toJSON(): never {
    throw new Error('Secret values cannot be serialized into a deployment plan. Use the public identity.');
  }
}

export async function readSecret(
  ref: SecretRef,
  clients: { secrets: Pick<SecretsManagerClient, 'send'>; ssm: Pick<SSMClient, 'send'> },
): Promise<ResolvedSecret> {
  let value: string | undefined;
  let version: string | undefined;
  if (ref.service === 'secrets-manager') {
    const result = await clients.secrets.send(
      new GetSecretValueCommand({
        SecretId: ref.name,
        ...(ref.version ? { VersionId: ref.version } : {}),
      }),
    );
    value = result.SecretString;
    version = result.VersionId;
  } else {
    const result = await clients.ssm.send(
      new GetParameterCommand({
        Name: ref.version ? `${ref.name}:${ref.version}` : ref.name,
        WithDecryption: true,
      }),
    );
    value = result.Parameter?.Value;
    version = result.Parameter?.Version?.toString();
  }
  if (!value || !version) {
    throw new Error(`Secret reference ${ref.name} returned no value or version.`);
  }
  if (ref.version && version !== ref.version) {
    throw new Error(`Secret reference ${ref.name} returned a different version.`);
  }
  if (ref.jsonField) {
    let document: unknown;
    try {
      document = JSON.parse(value);
    } catch {
      throw new Error(`Secret reference ${ref.name} is not a JSON document.`);
    }
    const field =
      document !== null && typeof document === 'object' && !Array.isArray(document)
        ? (document as Record<string, unknown>)[ref.jsonField]
        : undefined;
    if (typeof field !== 'string' || !field) {
      throw new Error(`Secret reference ${ref.name} has no nonempty string field '${ref.jsonField}'.`);
    }
    value = field;
  }
  return new ResolvedSecret(
    {
      service: ref.service,
      name: ref.name,
      version,
      ...(ref.jsonField ? { jsonField: ref.jsonField } : {}),
    },
    value,
  );
}

export function secretField(secret: ResolvedSecret): Fr {
  try {
    return Fr.fromHexString(secret.value());
  } catch {
    throw new Error(`Secret reference ${secret.identity.name} is not a valid field element.`);
  }
}

export function publicError(error: unknown, secrets: readonly ResolvedSecret[]): Error {
  let message = error instanceof Error ? error.message : 'Deployment operation failed.';
  for (const secret of secrets) {
    for (const value of [secret.value(), encodeURIComponent(secret.value())]) {
      message = message.replaceAll(value, '[redacted]');
    }
  }
  return new Error(message);
}
