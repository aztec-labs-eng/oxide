import { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/foundation/eth-address';

import { ENTRY_SCHEMA_VERSION, RELAYER_PROTOCOL, protocolMajor } from '@oxide/oxide-lib/manifest_protocols.js';

import { readFile } from 'node:fs/promises';

/**
 * Reader for the published `<deployment-env>.v4.json` deployment env manifest
 * (shape: scripts/src/generated/deployment-env-manifest-v4.schema.json). The relayer pins one entry by portal and
 * watches withdrawals on every other entry of the same rollup version that passes the protocol gate.
 */

/** The deployment-env-manifest fields the relayer uses for one deployment. */
export interface DeploymentEnvManifestPublicConfig {
  portal: EthAddress;
  l2Token: AztecAddress;
  rollupVersion: bigint;
  enclaveUrl: string;
  /** NameRegistry the entry was built against; the deposit relayer's state pins it. */
  registry: EthAddress;
  /** AccountMetadataRegistry the entry was built against; resolver-operator records are read from it. */
  accountMetadataRegistry: EthAddress;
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

/** One manifest deployment and the label that names it. */
export interface ResolvedManifestDeployment {
  label: string;
  publicConfig: DeploymentEnvManifestPublicConfig;
}

/** An entry the relayer cannot serve, with the reason it logs. */
export interface SkippedManifestDeployment {
  portal: string;
  label: string;
  reason: string;
}

export interface ResolvedDeploymentEnvManifest {
  current: ResolvedManifestDeployment;
  historical: ResolvedManifestDeployment[];
  skipped: SkippedManifestDeployment[];
}

/** Inputs for deployment-env-manifest resolution. Tests inject `fetch` to avoid network access. */
export interface ResolveDeploymentEnvManifestOptions {
  deploymentEnvManifestUrl: string;
  portal: EthAddress;
  fetch?: typeof fetch;
}

interface RawDeployment {
  schemaVersion?: unknown;
  portal?: unknown;
  label?: unknown;
  protocols?: { relayer?: unknown };
  rollupVersion?: unknown;
  l2Token?: unknown;
  enclaveUrl?: unknown;
  nameRegistry?: unknown;
  accountMetadataRegistry?: unknown;
  sipaFactory?: unknown;
  l2SipaBroadcaster?: unknown;
  depositSubsidyManager?: unknown;
  withdrawalSubsidyManager?: unknown;
  operationExecutor?: unknown;
  fpcFunder?: unknown;
}

interface DeploymentEnvManifestDocument {
  schemaVersion?: unknown;
  deployments?: unknown;
}

type ParsedRelayerDeployment =
  | { ok: true; deployment: ResolvedManifestDeployment }
  | ({ ok: false } & SkippedManifestDeployment);

/**
 * Total: every entry becomes either a deployment the relayer can serve or a reason it cannot (unknown entry schema,
 * missing or incompatible `protocols.relayer`, malformed field).
 */
function parseRelayerDeployment(raw: unknown): ParsedRelayerDeployment {
  const entry = (raw ?? {}) as RawDeployment;
  const portal = typeof entry.portal === 'string' ? entry.portal : '(no portal)';
  const label = typeof entry.label === 'string' ? entry.label : '(no label)';
  const fail = (reason: string): ParsedRelayerDeployment => ({ ok: false, portal, label, reason });

  if (entry.schemaVersion !== ENTRY_SCHEMA_VERSION) {
    return fail(`entry schemaVersion ${JSON.stringify(entry.schemaVersion)} unknown (want "${ENTRY_SCHEMA_VERSION}")`);
  }
  const relayerProtocol = entry.protocols?.relayer;
  if (typeof relayerProtocol !== 'string') {
    return fail('no protocols.relayer');
  }
  let major: number;
  try {
    major = protocolMajor(relayerProtocol);
  } catch (err: unknown) {
    return fail(`protocols.relayer ${JSON.stringify(relayerProtocol)}: ${message(err)}`);
  }
  if (major !== protocolMajor(RELAYER_PROTOCOL)) {
    return fail(`protocols.relayer ${relayerProtocol} incompatible with this relayer (${RELAYER_PROTOCOL})`);
  }
  try {
    return {
      ok: true,
      deployment: {
        label,
        publicConfig: {
          portal: EthAddress.fromString(portal),
          l2Token: AztecAddress.fromStringUnsafe(field(entry, 'l2Token')),
          rollupVersion: rollupVersionOf(field(entry, 'rollupVersion')),
          enclaveUrl: field(entry, 'enclaveUrl'),
          registry: EthAddress.fromString(field(entry, 'nameRegistry')),
          accountMetadataRegistry: EthAddress.fromString(field(entry, 'accountMetadataRegistry')),
          sipaFactory: EthAddress.fromString(field(entry, 'sipaFactory')),
          sipaBroadcaster: AztecAddress.fromStringUnsafe(field(entry, 'l2SipaBroadcaster')),
          depositSubsidyManager: parseAddressOrZero(entry.depositSubsidyManager),
          withdrawalSubsidyManager: parseAddressOrZero(entry.withdrawalSubsidyManager),
          operationExecutor: EthAddress.fromString(field(entry, 'operationExecutor')),
          fpcFunder: EthAddress.fromString(field(entry, 'fpcFunder')),
        },
      },
    };
  } catch (err: unknown) {
    return fail(message(err));
  }
}

/** Fetch `<deployment-env>.v4.json`, pin one entry by portal, and collect the other same-rollup entries. */
export async function resolveDeploymentEnvManifest(
  opts: ResolveDeploymentEnvManifestOptions,
): Promise<ResolvedDeploymentEnvManifest> {
  const url = opts.deploymentEnvManifestUrl;
  const entries = await readDocument(url, opts.fetch ?? fetch);
  const wanted = opts.portal.toString().toLowerCase();
  const pinnedRaw = entries.find(e => typeof e.portal === 'string' && e.portal.toLowerCase() === wanted);
  if (!pinnedRaw) {
    const available = entries.map(e => `${String(e.label)}:${String(e.portal)}`).join(', ') || '(none)';
    throw new Error(
      `deployment env manifest ${url} has no deployment with portal ${opts.portal} (available: ${available}).`,
    );
  }
  const pinned = parseRelayerDeployment(pinnedRaw);
  if (!pinned.ok) {
    throw new Error(
      `deployment env manifest ${url}: pinned deployment ${pinned.portal} (${pinned.label}): ${pinned.reason}`,
    );
  }
  const current = pinned.deployment;
  const historical: ResolvedManifestDeployment[] = [];
  const skipped: SkippedManifestDeployment[] = [];
  const portals = new Set([wanted]);
  for (const raw of entries) {
    if (raw === pinnedRaw) {
      continue;
    }
    const parsed = parseRelayerDeployment(raw);
    if (!parsed.ok) {
      const { ok: _ok, ...skip } = parsed;
      skipped.push(skip);
      continue;
    }
    const { publicConfig } = parsed.deployment;
    const portal = publicConfig.portal.toString().toLowerCase();
    if (publicConfig.rollupVersion !== current.publicConfig.rollupVersion || portals.has(portal)) {
      continue;
    }
    portals.add(portal);
    historical.push(parsed.deployment);
  }
  return { current, historical, skipped };
}

function rollupVersionOf(value: string): bigint {
  if (!/^[0-9]+$/.test(value)) {
    throw new Error(`rollupVersion ${JSON.stringify(value)} is not a decimal integer`);
  }
  return BigInt(value);
}

function field(entry: RawDeployment, key: keyof RawDeployment): string {
  const value = entry[key];
  if (typeof value !== 'string') {
    throw new Error(`${key} missing`);
  }
  return value;
}

/** Parse a manifest address field, defaulting an absent field to the zero-address sentinel the schema uses for
 *  "not yet provisioned". */
function parseAddressOrZero(value: unknown): EthAddress {
  return typeof value === 'string' && value ? EthAddress.fromString(value) : EthAddress.ZERO;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function readDocument(url: string, fetchFn: typeof fetch): Promise<RawDeployment[]> {
  const raw = await fetchRaw(url, fetchFn);
  let doc: DeploymentEnvManifestDocument;
  try {
    doc = JSON.parse(raw) as DeploymentEnvManifestDocument;
  } catch (err: unknown) {
    throw new Error(`deployment env manifest ${url} is not valid JSON: ${message(err)}`);
  }
  if (doc?.schemaVersion !== '4') {
    throw new Error(
      `deployment env manifest ${url} has unsupported schemaVersion ${JSON.stringify(doc?.schemaVersion)} (want "4"; the relayer reads <env>.v4.json).`,
    );
  }
  if (!Array.isArray(doc.deployments)) {
    throw new Error(`deployment env manifest ${url} has no deployments array.`);
  }
  return doc.deployments as RawDeployment[];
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
