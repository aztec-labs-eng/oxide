import { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/foundation/eth-address';

import { readFile } from 'node:fs/promises';

export interface EnvManifestPublicConfig {
  portal: EthAddress;
  l2Token: AztecAddress;
  rollupVersion: bigint;
  enclaveUrl: string;
  registry: EthAddress;
  sipaBroadcaster: AztecAddress;
  depositSubsidyManager: EthAddress;
  withdrawalSubsidyManager: EthAddress;
  operationExecutor: EthAddress;
  fpcFunder: EthAddress;
}

export interface ResolvedEnvManifest {
  selectedVersion: string;
  publicConfig: EnvManifestPublicConfig;
}

export interface ResolveEnvManifestOptions {
  envManifestUrl: string;
  version: string;
  fetch?: typeof fetch;
}

interface EnvManifestDocument {
  schemaVersion?: unknown;
  shared: { accountRegistry: string; sipaBroadcaster?: string };
  versions?: Record<string, { current?: VersionEntry }>;
}
interface VersionEntry {
  portal: string;
  l2Token: string;
  rollupVersion: string;
  enclaveUrl: string;
  depositSubsidyManager?: string;
  withdrawalSubsidyManager?: string;
  operationExecutor: string;
  fpcFunder: string;
}

function requireShared(doc: EnvManifestDocument, key: 'sipaBroadcaster', url: string): string {
  const value = doc.shared[key];
  if (!value) {
    throw new Error(`env manifest ${url} has no shared.${key} — re-run \`oxide resolver apply\` to publish it.`);
  }
  return value;
}

export async function resolveEnvManifest(opts: ResolveEnvManifestOptions): Promise<ResolvedEnvManifest> {
  const doc = await readDocument(opts.envManifestUrl, opts.fetch ?? fetch);

  const current = doc.versions?.[opts.version]?.current;
  if (!current) {
    const available =
      Object.keys(doc.versions ?? {})
        .sort()
        .join(', ') || '(none)';
    throw new Error(`env manifest ${opts.envManifestUrl} has no versions.${opts.version} (available: ${available}).`);
  }

  return {
    selectedVersion: opts.version,
    publicConfig: {
      portal: EthAddress.fromString(current.portal),
      l2Token: AztecAddress.fromStringUnsafe(current.l2Token),
      rollupVersion: BigInt(current.rollupVersion),
      enclaveUrl: current.enclaveUrl,
      registry: EthAddress.fromString(doc.shared.accountRegistry),
      sipaBroadcaster: AztecAddress.fromStringUnsafe(requireShared(doc, 'sipaBroadcaster', opts.envManifestUrl)),
      depositSubsidyManager: parseAddressOrZero(current.depositSubsidyManager),
      withdrawalSubsidyManager: parseAddressOrZero(current.withdrawalSubsidyManager),
      operationExecutor: EthAddress.fromString(current.operationExecutor),
      fpcFunder: EthAddress.fromString(current.fpcFunder),
    },
  };
}

function parseAddressOrZero(value: string | undefined): EthAddress {
  return value ? EthAddress.fromString(value) : EthAddress.ZERO;
}

async function readDocument(url: string, fetchFn: typeof fetch): Promise<EnvManifestDocument> {
  const raw = await fetchRaw(url, fetchFn);
  let doc: EnvManifestDocument;
  try {
    doc = JSON.parse(raw) as EnvManifestDocument;
  } catch (err: unknown) {
    throw new Error(`env manifest ${url} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (doc?.schemaVersion !== '3') {
    throw new Error(
      `env manifest ${url} has unsupported schemaVersion ${JSON.stringify(doc?.schemaVersion)} (want "3").`,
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
    throw new Error(`env manifest fetch ${url} returned HTTP ${res.status}`);
  }
  return res.text();
}
