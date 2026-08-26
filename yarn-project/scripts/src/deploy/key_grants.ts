/* eslint-disable camelcase -- keys mirror the external KMS registry YAML contract */
import { confirmPhrase } from '@oxide/deploy-lib/approval.js';
import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import { type Env, parseEnvFlag } from '@oxide/deploy-lib/env.js';
import { environmentFor } from '@oxide/deploy-lib/environment_config.js';

import {
  DescribeKeyCommand,
  type GrantListEntry,
  KMSClient,
  ListGrantsCommand,
  RevokeGrantCommand,
} from '@aws-sdk/client-kms';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';

import { assertEnvironmentDestroyAllowed } from './environment_destroy.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const IamRoleArnSchema = z.string().regex(/^arn:aws:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]+$/);
const KeyManifestSchema = z
  .object({
    keys: z.array(
      z
        .object({
          id: z.string().min(1),
          tier: z.string().min(1),
          provision: z
            .object({
              name: z.string().min(1),
              workload_role_arns: z.array(IamRoleArnSchema).optional().default([]),
            })
            .passthrough()
            .optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

interface RegistrySpec {
  label: string;
  manifestPath: string;
  workloadRole: (env: Env, accountId: string) => string;
}

export interface WorkloadGrantTarget {
  registry: string;
  keyId: string;
  keyAlias: string;
  workloadRoleArns: string[];
}

export interface WorkloadGrantRevocation {
  keyArn: string;
  keyAlias: string;
  keyId: string;
  registry: string;
  grantId: string;
  grantName?: string;
  granteePrincipal: string;
}

function registrySpecs(env: Env): RegistrySpec[] {
  return [
    {
      label: 'protocol',
      manifestPath: path.join(
        REPO_ROOT,
        'infra',
        'protocol',
        'bootstrap',
        'stacks',
        '30-keys',
        'keys',
        `${env}.keys.yaml`,
      ),
      workloadRole: (name, accountId) => `arn:aws:iam::${accountId}:role/oxide-deploy-${name}`,
    },
    {
      label: 'resolver',
      manifestPath: path.join(
        REPO_ROOT,
        'infra',
        'resolver',
        'bootstrap',
        'stacks',
        '30-keys',
        'keys',
        `${env}.keys.yaml`,
      ),
      workloadRole: (name, accountId) => `arn:aws:iam::${accountId}:role/oxide-resolver-deploy-${name}`,
    },
  ];
}

export function workloadGrantTargets(env: Env): WorkloadGrantTarget[] {
  const accountId = environmentFor(env).aws.account_id;
  const targets: WorkloadGrantTarget[] = [];
  for (const registry of registrySpecs(env)) {
    if (!existsSync(registry.manifestPath)) {
      continue;
    }
    const manifest = KeyManifestSchema.parse(parse(readFileSync(registry.manifestPath, 'utf8')));
    const allowedRole = registry.workloadRole(env, accountId);
    for (const key of manifest.keys) {
      const provision = key.provision;
      if (!provision || provision.workload_role_arns.length === 0) {
        continue;
      }
      const unexpected = provision.workload_role_arns.filter(arn => arn !== allowedRole);
      if (unexpected.length > 0) {
        throw new Error(
          `${registry.label} key '${key.id}' names workload roles outside the environment destroy contract: ` +
            `${unexpected.join(', ')}. Expected only ${allowedRole}. Nothing was revoked.`,
        );
      }
      if (!provision.name.startsWith(`oxide-${env}-`)) {
        throw new Error(
          `${registry.label} key '${key.id}' uses alias name '${provision.name}' outside oxide-${env}-*. ` +
            'Nothing was revoked.',
        );
      }
      targets.push({
        registry: registry.label,
        keyId: key.id,
        keyAlias: `alias/${provision.name}`,
        workloadRoleArns: [...new Set(provision.workload_role_arns)].sort(),
      });
    }
  }
  const aliases = targets.map(target => target.keyAlias);
  if (new Set(aliases).size !== aliases.length) {
    throw new Error(`duplicate retained key aliases in ${env} registries. Nothing was revoked.`);
  }
  return targets;
}

export function matchingWorkloadGrants(
  grants: readonly GrantListEntry[],
  workloadRoleArns: readonly string[],
): Array<GrantListEntry & { GrantId: string; GranteePrincipal: string }> {
  const roles = new Set(workloadRoleArns);
  return grants.flatMap(grant => {
    if (!grant.GranteePrincipal || !roles.has(grant.GranteePrincipal)) {
      return [];
    }
    if (!grant.GrantId) {
      throw new Error(`KMS returned a workload grant for ${grant.GranteePrincipal} without a grant ID.`);
    }
    return [{ ...grant, GrantId: grant.GrantId, GranteePrincipal: grant.GranteePrincipal }];
  });
}

async function listGrants(kms: KMSClient, keyArn: string): Promise<GrantListEntry[]> {
  const grants: GrantListEntry[] = [];
  let marker: string | undefined;
  do {
    const page = await kms.send(new ListGrantsCommand({ KeyId: keyArn, Marker: marker, Limit: 100 }));
    grants.push(...(page.Grants ?? []));
    marker = page.Truncated ? page.NextMarker : undefined;
    if (page.Truncated && !marker) {
      throw new Error(`KMS truncated grants for ${keyArn} without returning a continuation marker.`);
    }
  } while (marker);
  return grants;
}

async function planRevocations(kms: KMSClient, env: Env): Promise<WorkloadGrantRevocation[]> {
  const accountId = environmentFor(env).aws.account_id;
  const nested = await Promise.all(
    workloadGrantTargets(env).map(async target => {
      let metadata;
      try {
        metadata = (await kms.send(new DescribeKeyCommand({ KeyId: target.keyAlias }))).KeyMetadata;
      } catch (error) {
        if ((error as { name?: string }).name === 'NotFoundException') {
          return [];
        }
        throw error;
      }
      if (!metadata?.Arn || metadata.KeyManager !== 'CUSTOMER' || metadata.Arn.split(':')[4] !== accountId) {
        throw new Error(
          `${target.registry} key '${target.keyId}' alias ${target.keyAlias} did not resolve to a customer-managed ` +
            `key in account ${accountId}. Nothing was revoked.`,
        );
      }
      return matchingWorkloadGrants(await listGrants(kms, metadata.Arn), target.workloadRoleArns).map(grant => ({
        keyArn: metadata.Arn!,
        keyAlias: target.keyAlias,
        keyId: target.keyId,
        registry: target.registry,
        grantId: grant.GrantId,
        grantName: grant.Name,
        granteePrincipal: grant.GranteePrincipal,
      }));
    }),
  );
  return nested.flat();
}

async function waitForRevocations(kms: KMSClient, planned: readonly WorkloadGrantRevocation[]): Promise<void> {
  const targets = new Map<string, Set<string>>();
  for (const grant of planned) {
    const roles = targets.get(grant.keyArn) ?? new Set<string>();
    roles.add(grant.granteePrincipal);
    targets.set(grant.keyArn, roles);
  }
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const remaining = (
      await Promise.all(
        [...targets].map(async ([keyArn, roles]) => matchingWorkloadGrants(await listGrants(kms, keyArn), [...roles])),
      )
    ).flat();
    if (remaining.length === 0) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
  throw new Error('KMS still reports environment workload grants after revocation; deploy roles were not deleted.');
}

export async function revokeEnvironmentWorkloadGrants(env: Env): Promise<number> {
  assertEnvironmentDestroyAllowed(env);
  const config = environmentFor(env);
  const kms = new KMSClient({ region: config.aws.region, credentials: cliCredentialProvider() });
  const planned = await planRevocations(kms, env);
  await Promise.all(
    planned.map(grant =>
      kms.send(
        new RevokeGrantCommand({
          KeyId: grant.keyArn,
          GrantId: grant.grantId,
        }),
      ),
    ),
  );
  await waitForRevocations(kms, planned);
  for (const grant of planned) {
    process.stderr.write(
      `revoked ${grant.registry}/${grant.keyId} grant ${grant.grantId} for ${grant.granteePrincipal}\n`,
    );
  }
  return planned.length;
}

export async function revokeKeyGrantsCommand(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  assertEnvironmentDestroyAllowed(env);
  if (!argv.includes('--yes')) {
    await confirmPhrase(`Revoke retained-key workload grants for '${env}'?`, `revoke grants ${env}`);
  }
  const count = await revokeEnvironmentWorkloadGrants(env);
  process.stderr.write(`Revoked ${count} retained-key workload grant(s) for '${env}'.\n`);
}
