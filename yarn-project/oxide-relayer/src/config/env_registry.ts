import { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/foundation/eth-address';

import { readFile } from 'node:fs/promises';

/**
 * Reader for the published `<env>.json` env registry (shape: scripts/src/generated/env-registry.schema.json).
 */

/** The env-registry fields the relayer uses for a selected version. */
export interface EnvRegistryPublicConfig {
  portal: EthAddress;
  l2Token: AztecAddress;
  rollupVersion: bigint;
  enclaveUrl: string;
  registry: EthAddress;
  sipaBroadcaster: AztecAddress;
  /** Deposit-flow SubsidyManager, or undefined when the registry hasn't provisioned one (zero address). */
  depositSubsidyManager?: EthAddress;
  /** Withdrawal-flow SubsidyManager, or undefined when the registry hasn't provisioned one (zero address). */
  withdrawalSubsidyManager?: EthAddress;
  operationExecutor: EthAddress;
}

export interface ResolvedEnvRegistry {
  selectedVersion: string;
  publicConfig: EnvRegistryPublicConfig;
}

/** Inputs for env-registry resolution. Tests inject `fetch` to avoid network access. */
export interface ResolveEnvRegistryOptions {
  envRegistryUrl: string;
  version: string;
  fetch?: typeof fetch;
}

/** The slice of the document the relayer reads; the publisher's schema guarantees the rest. */
interface EnvRegistryDocument {
  schemaVersion?: unknown;
  shared: { accountRegistry: string };
  versions?: Record<string, { current?: VersionEntry }>;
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
}

/** Fetch `<env>.json`, select `versions.<version>.current`, and read the fields the relayer uses. */
export async function resolveEnvRegistry(opts: ResolveEnvRegistryOptions): Promise<ResolvedEnvRegistry> {
  const doc = await readDocument(opts.envRegistryUrl, opts.fetch ?? fetch);

  const current = doc.versions?.[opts.version]?.current;
  if (!current) {
    const available =
      Object.keys(doc.versions ?? {})
        .sort()
        .join(', ') || '(none)';
    throw new Error(`env registry ${opts.envRegistryUrl} has no versions.${opts.version} (available: ${available}).`);
  }

  return {
    selectedVersion: opts.version,
    publicConfig: {
      portal: EthAddress.fromString(current.portal),
      l2Token: AztecAddress.fromStringUnsafe(current.l2Token),
      rollupVersion: BigInt(current.rollupVersion),
      enclaveUrl: current.enclaveUrl,
      registry: EthAddress.fromString(doc.shared.accountRegistry),
      sipaBroadcaster: AztecAddress.fromStringUnsafe(current.l2SipaBroadcaster),
      depositSubsidyManager: parseProvisionedAddress(current.depositSubsidyManager),
      withdrawalSubsidyManager: parseProvisionedAddress(current.withdrawalSubsidyManager),
      operationExecutor: EthAddress.fromString(current.operationExecutor),
    },
  };
}

/** Parse a registry address field, treating the zero-address sentinel (or an absent field, for
 *  older/hand-built documents) as "not yet provisioned" rather than a real address. */
function parseProvisionedAddress(value: string | undefined): EthAddress | undefined {
  if (!value) {
    return undefined;
  }
  const address = EthAddress.fromString(value);
  return address.isZero() ? undefined : address;
}

async function readDocument(url: string, fetchFn: typeof fetch): Promise<EnvRegistryDocument> {
  const raw = await fetchRaw(url, fetchFn);
  let doc: EnvRegistryDocument;
  try {
    doc = JSON.parse(raw) as EnvRegistryDocument;
  } catch (err: unknown) {
    throw new Error(`env registry ${url} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (doc?.schemaVersion !== '3') {
    throw new Error(
      `env registry ${url} has unsupported schemaVersion ${JSON.stringify(doc?.schemaVersion)} (want "3").`,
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
    throw new Error(`env registry fetch ${url} returned HTTP ${res.status}`);
  }
  return res.text();
}
