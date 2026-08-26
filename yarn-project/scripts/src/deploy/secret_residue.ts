import { confirmPhrase } from '@oxide/deploy-lib/approval.js';
import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import { type Env, parseEnvFlag } from '@oxide/deploy-lib/env.js';
import { environmentFor } from '@oxide/deploy-lib/environment_config.js';

import {
  DeleteSecretCommand,
  DescribeSecretCommand,
  ListSecretsCommand,
  RestoreSecretCommand,
  type SecretListEntry,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';

import { assertEnvironmentDestroyAllowed } from './environment_destroy.js';

export interface SecretResidue {
  arn: string;
  name: string;
  pendingDeletion: boolean;
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export function secretResidueCandidates(env: Env, secrets: readonly SecretListEntry[]): SecretResidue[] {
  const prefix = `oxide/${env}/`;
  return secrets
    .filter(secret => secret.Name?.startsWith(prefix))
    .map(secret => {
      const tags = new Map((secret.Tags ?? []).flatMap(tag => (tag.Key && tag.Value ? [[tag.Key, tag.Value]] : [])));
      if (tags.get('oxide:env') !== env || tags.get('oxide:managed-by') !== 'terraform') {
        throw new Error(
          `secret '${secret.Name}' is under ${prefix} but lacks the exact Terraform environment tags. ` +
            'Nothing was force-deleted.',
        );
      }
      if (!secret.ARN || !secret.Name) {
        throw new Error(`Secrets Manager returned tagged ${prefix} residue without an ARN and name.`);
      }
      return { arn: secret.ARN, name: secret.Name, pendingDeletion: secret.DeletedDate !== undefined };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function listEnvironmentSecrets(client: SecretsManagerClient, env: Env): Promise<SecretResidue[]> {
  const found: SecretListEntry[] = [];
  let token: string | undefined;
  do {
    const page = await client.send(
      new ListSecretsCommand({
        IncludePlannedDeletion: true,
        Filters: [{ Key: 'name', Values: [`oxide/${env}/`] }],
        MaxResults: 100,
        NextToken: token,
      }),
    );
    found.push(...(page.SecretList ?? []));
    token = page.NextToken;
  } while (token);
  return secretResidueCandidates(env, found);
}

async function forceDelete(client: SecretsManagerClient, secret: SecretResidue): Promise<void> {
  if (secret.pendingDeletion) {
    await client.send(new RestoreSecretCommand({ SecretId: secret.arn }));
  }
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await client.send(new DeleteSecretCommand({ SecretId: secret.arn, ForceDeleteWithoutRecovery: true }));
      return;
    } catch (error) {
      if ((error as { name?: string }).name !== 'InvalidRequestException' || attempt === 9) {
        throw error;
      }
      await wait(1_000);
    }
  }
}

async function stillExists(client: SecretsManagerClient, arn: string): Promise<boolean> {
  try {
    await client.send(new DescribeSecretCommand({ SecretId: arn }));
    return true;
  } catch (error) {
    if ((error as { name?: string }).name === 'ResourceNotFoundException') {
      return false;
    }
    throw error;
  }
}

async function waitUntilGone(client: SecretsManagerClient, secrets: readonly SecretResidue[]): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const remaining: SecretResidue[] = [];
    const exists = await Promise.all(secrets.map(secret => stillExists(client, secret.arn)));
    for (const [index, present] of exists.entries()) {
      if (present) {
        remaining.push(secrets[index]!);
      }
    }
    if (remaining.length === 0) {
      return;
    }
    if (attempt === 59) {
      throw new Error(
        `Secrets Manager still reserves ${remaining.map(secret => secret.name).join(', ')} after 60s. ` +
          'The environment destroy stopped before reporting success.',
      );
    }
    await wait(1_000);
  }
}

export async function purgeEnvironmentSecretResidue(env: Env): Promise<number> {
  assertEnvironmentDestroyAllowed(env);
  const config = environmentFor(env);
  const client = new SecretsManagerClient({
    region: config.aws.region,
    credentials: cliCredentialProvider(),
    maxAttempts: 10,
    retryMode: 'adaptive',
  });
  const secrets = await listEnvironmentSecrets(client, env);
  await Promise.all(secrets.map(secret => forceDelete(client, secret)));
  await waitUntilGone(client, secrets);
  for (const secret of secrets) {
    process.stderr.write(`force-deleted ${secret.name} (${secret.arn})\n`);
  }
  return secrets.length;
}

export async function purgeSecretResidueCommand(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  assertEnvironmentDestroyAllowed(env);
  if (!argv.includes('--yes')) {
    await confirmPhrase(
      `Force-delete Terraform-owned Secrets Manager residue for ephemeral '${env}'?`,
      `purge secrets ${env}`,
    );
  }
  const count = await purgeEnvironmentSecretResidue(env);
  process.stderr.write(`Purged ${count} Secrets Manager residue entr${count === 1 ? 'y' : 'ies'} for '${env}'.\n`);
}
