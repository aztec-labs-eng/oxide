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
  /** NameRegistry — the root the deposit relayer reads records through. */
  registry: EthAddress;
  /** SIPAFactory — the CREATE2 deployer every SIPA address commits to; sweep deploys target it. */
  sipaFactory: EthAddress;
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
  current: ResolvedManifestDeployment;
  historical: ResolvedManifestDeployment[];
}

/** One manifest deployment and the version label that contains it. */
export interface ResolvedManifestDeployment {
  versionLabel: string;
  publicConfig: DeploymentEnvManifestPublicConfig;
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
  shared: { nameRegistry: string; sipaFactory: string };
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

/** Fetch `<deployment-env>.json` and select every deployment on the selected current deployment's rollup version. */
export async function resolveDeploymentEnvManifest(
  opts: ResolveDeploymentEnvManifestOptions,
): Promise<ResolvedDeploymentEnvManifest> {
  const doc = await readDocument(opts.deploymentEnvManifestUrl, opts.fetch ?? fetch);

  const selectedEntry = doc.versions?.[opts.version]?.current;
  if (!selectedEntry) {
    const available =
      Object.keys(doc.versions ?? {})
        .sort()
        .join(', ') || '(none)';
    throw new Error(
      `deployment env manifest ${opts.deploymentEnvManifestUrl} has no versions.${opts.version} (available: ${available}).`,
    );
  }

  const registry = EthAddress.fromString(doc.shared.nameRegistry);
  const sipaFactory = EthAddress.fromString(doc.shared.sipaFactory);
  const selectedRollupVersion = BigInt(selectedEntry.rollupVersion);
  const current: ResolvedManifestDeployment = {
    versionLabel: opts.version,
    publicConfig: parseDeployment(selectedEntry, registry, sipaFactory),
  };
  const historical: ResolvedManifestDeployment[] = [];
  const portals = new Set([current.publicConfig.portal.toString().toLowerCase()]);
  const versions = doc.versions ?? {};

  for (const versionLabel of Object.keys(versions).sort()) {
    const record = versions[versionLabel];
    const entries = [record.current, ...(record.history ?? [])];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry || (versionLabel === opts.version && i === 0)) {
        continue;
      }
      if (BigInt(entry.rollupVersion) !== selectedRollupVersion) {
        continue;
      }
      const publicConfig = parseDeployment(entry, registry, sipaFactory);
      const portal = publicConfig.portal.toString().toLowerCase();
      if (portals.has(portal)) {
        continue;
      }
      portals.add(portal);
      historical.push({ versionLabel, publicConfig });
    }
  }

  return {
    selectedVersion: opts.version,
    current,
    historical,
  };
}

function parseDeployment(
  entry: VersionEntry,
  registry: EthAddress,
  sipaFactory: EthAddress,
): DeploymentEnvManifestPublicConfig {
  return {
    portal: EthAddress.fromString(entry.portal),
    l2Token: AztecAddress.fromStringUnsafe(entry.l2Token),
    rollupVersion: BigInt(entry.rollupVersion),
    enclaveUrl: entry.enclaveUrl,
    registry,
    sipaFactory,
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
