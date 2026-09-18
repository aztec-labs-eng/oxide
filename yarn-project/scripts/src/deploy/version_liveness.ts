import type { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { readAccountMetadataRegistry, readResolverOperator } from '@oxide/l1-contracts';

import { type Address, type Hex, createPublicClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { type PublishClients, defaultClients, readStoredManifest } from '../lib/deployment_env_manifest.js';

/** What binds users to a version: the on-chain resolver record's Portal, and the portals the published manifest lists. */
export interface VersionLiveness {
  resolverRecordPortal?: string;
  manifestPortals: string[];
  manifestLabels: string[];
}

export interface VersionTuple {
  version: string;
  portal?: string;
}

/**
 * The reasons a version must not be torn down, each with its exit. Empty when nothing routes to it and nothing
 * advertises it. This is a routing and publication guard: it does not show that the version's deposits have settled.
 */
export function teardownBlockers(live: VersionLiveness, tuple: VersionTuple): string[] {
  const same = (a: string | undefined, b: string | undefined): boolean =>
    a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();
  const blockers: string[] = [];
  if (same(live.resolverRecordPortal, tuple.portal)) {
    blockers.push(
      `the deployment env's resolver record names its Portal ${tuple.portal}; cut the resolver over to another ` +
        'version first (07-resolver-cutover).',
    );
  }
  if (tuple.portal !== undefined && live.manifestPortals.some(p => same(p, tuple.portal))) {
    blockers.push(
      `the published manifest lists its portal ${tuple.portal}; retire the entry first ` +
        `(05-manifest --remove ${tuple.portal}).`,
    );
  } else if (live.manifestLabels.includes(tuple.version)) {
    blockers.push(
      `the published manifest lists an entry labelled '${tuple.version}' and this version records ` +
        `${tuple.portal === undefined ? 'no portal' : `portal ${tuple.portal}`}; retire that entry first ` +
        '(05-manifest --remove <portal>).',
    );
  }
  return blockers;
}

/**
 * Read both facts. A deployment env without recorded contracts has no resolver record; one without manifest handles
 * advertises nothing. A resolver record without a URL was never signed up and names no Portal.
 */
export async function readVersionLiveness(
  envState: DeploymentEnvState,
  opts: { manifestKey: string; clients?: PublishClients },
): Promise<VersionLiveness> {
  const [nameRegistry, l1RpcUrl, bucket] = await Promise.all([
    envState.getNameRegistry(),
    envState.l1RpcUrl(),
    envState.getDeploymentEnvManifestBucket(),
  ]);
  let resolverRecordPortal: string | undefined;
  if (nameRegistry) {
    const client = createPublicClient({ transport: http(l1RpcUrl) });
    const owner = privateKeyToAccount((await envState.resolverRecordOwnerKey()) as Hex).address;
    const registry = await readAccountMetadataRegistry(client, nameRegistry as Address);
    const record = await readResolverOperator(client, registry, owner);
    resolverRecordPortal = record.url ? record.oxidePortal : undefined;
  }
  const manifest = bucket
    ? await readStoredManifest((opts.clients ?? defaultClients()).s3, bucket, opts.manifestKey)
    : undefined;
  return {
    resolverRecordPortal,
    manifestPortals: manifest?.deployments.map(d => d.portal) ?? [],
    manifestLabels: manifest?.deployments.map(d => d.label) ?? [],
  };
}
