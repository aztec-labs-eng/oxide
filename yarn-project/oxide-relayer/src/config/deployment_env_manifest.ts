import { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/foundation/eth-address';

import { readFile } from 'node:fs/promises';

/**
 * Reader for the published `<deployment-env>.json` deployment env manifest
 * (shape: scripts/src/generated/deployment-env-manifest.schema.json).
 */

/** The deployment-env-manifest fields the relayer uses for a selected version. */
export interface DeploymentEnvManifestPublicConfig {
  portal: EthAddress;
  l2Token: AztecAddress;
  rollupVersion: bigint;
  enclaveUrl: string;
  registry: EthAddress;
  sipaBroadcaster: AztecAddress;
  /** DepositSubsidyManager; the zero address if the manifest hasn't provisioned one yet. */
  depositSubsidyManager: EthAddress;
  /** WithdrawalSubsidyManager; the zero address if the manifest hasn't provisioned one yet. */
  withdrawalSubsidyManager: EthAddress;
  operationExecutor: EthAddress;
  fpcFunder: EthAddress;
}

export interface ResolvedDeploymentEnvManifest {
  selectedVersion: string;
  current: DeploymentEnvManifestPublicConfig;
  history: DeploymentEnvManifestPublicConfig[];
}

/** Inputs for deployment-env-manifest resolution. Tests inject `fetch` to avoid network access. */
export interface ResolveDeploymentEnvManifestOptions {
  deploymentEnvManifestUrl: string;
  version: string;
  fetch?: typeof fetch;
}

/** The slice of the document the relayer reads; the publisher's schema guarantees the rest. */
interface DeploymentEnvManifestDocument {
  schemaVersion?: unknown;
  shared: { accountRegistry: string };
  versions?: Record<string, { current?: VersionEntry; history?: VersionEntry[] }>;
}
interface VersionEntry {
  portal: string;
  l2Token: string;
  rollupVersion: string;
  enclaveUrl: string;
  l2SipaBroadcaster: string;
  depositSubsidyManager?: string;
  withdrawalSubsidyManager?: string;
  operationExecutor: string;
  fpcFunder: string;
}

/** Fetch the current and historical Oxide deployments recorded under the selected rollup version. */
export async function resolveDeploymentEnvManifest(
  opts: ResolveDeploymentEnvManifestOptions,
): Promise<ResolvedDeploymentEnvManifest> {
  const doc = await readDocument(opts.deploymentEnvManifestUrl, opts.fetch ?? fetch);

  const record = doc.versions?.[opts.version];
  if (!record?.current) {
    const available =
      Object.keys(doc.versions ?? {})
        .sort()
        .join(', ') || '(none)';
    throw new Error(
      `deployment env manifest ${opts.deploymentEnvManifestUrl} has no versions.${opts.version} (available: ${available}).`,
    );
  }

  const registry = EthAddress.fromString(doc.shared.accountRegistry);
  const current = parseDeployment(record.current, registry);
  const history = (record.history ?? []).map(entry => parseDeployment(entry, registry));
  const portals = new Set<string>();
  for (const deployment of [current, ...history]) {
    const portal = deployment.portal.toString().toLowerCase();
    if (portals.has(portal)) {
      throw new Error(
        `deployment env manifest ${opts.deploymentEnvManifestUrl} contains duplicate portal ${portal}.`,
      );
    }
    portals.add(portal);
  }

  return {
    selectedVersion: opts.version,
    current,
    history,
  };
}

function parseDeployment(entry: VersionEntry, registry: EthAddress): DeploymentEnvManifestPublicConfig {
  return {
    portal: EthAddress.fromString(entry.portal),
    l2Token: AztecAddress.fromStringUnsafe(entry.l2Token),
    rollupVersion: BigInt(entry.rollupVersion),
    enclaveUrl: entry.enclaveUrl,
    registry,
    sipaBroadcaster: AztecAddress.fromStringUnsafe(entry.l2SipaBroadcaster),
    depositSubsidyManager: parseAddressOrZero(entry.depositSubsidyManager),
    withdrawalSubsidyManager: parseAddressOrZero(entry.withdrawalSubsidyManager),
    operationExecutor: EthAddress.fromString(entry.operationExecutor),
    fpcFunder: EthAddress.fromString(entry.fpcFunder),
  };
}

/** Parse a manifest address field, defaulting an absent field (older/hand-built documents predating it) to the
 *  same zero-address sentinel the schema uses for "not yet provisioned". */
function parseAddressOrZero(value: string | undefined): EthAddress {
  return value ? EthAddress.fromString(value) : EthAddress.ZERO;
}

async function readDocument(url: string, fetchFn: typeof fetch): Promise<DeploymentEnvManifestDocument> {
  const raw = await fetchRaw(url, fetchFn);
  let doc: DeploymentEnvManifestDocument;
  try {
    doc = JSON.parse(raw) as DeploymentEnvManifestDocument;
  } catch (err: unknown) {
    throw new Error(
      `deployment env manifest ${url} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (doc?.schemaVersion !== '3') {
    throw new Error(
      `deployment env manifest ${url} has unsupported schemaVersion ${JSON.stringify(doc?.schemaVersion)} (want "3").`,
    );
  }
  return doc;
}

async function fetchRaw(url: string, fetchFn: typeof fetch): Promise<string> {
  if (url.startsWith('file://')) {
    return readFile(new URL(url), 'utf8');
  }
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    return readFile(url, 'utf8');
  }
  const res = await fetchFn(url);
  if (!res.ok) {
    throw new Error(`deployment env manifest fetch ${url} returned HTTP ${res.status}`);
  }
  return res.text();
}
