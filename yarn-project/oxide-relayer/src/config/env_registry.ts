import { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/foundation/eth-address';

import { readFile } from 'node:fs/promises';

/**
 * Reader for the published `<env>.json` env registry (shape: scripts/src/generated/env-registry.schema.json).
 * A `schemaVersion: "2"` document always carries every field, so this just selects a version and reads the ones
 * the relayer uses. Validating the document is the publisher's job.
 */

/** The env-registry fields the relayer uses for a selected version. */
export interface EnvRegistryPublicConfig {
  portal: EthAddress; // L1 TEEPortal
  l2Token: AztecAddress; // L2 AssertedToken
  rollupVersion: bigint;
  enclaveUrl: string; // TEE endpoint
  registry: EthAddress; // env-shared L1 name Registry
  sipaBroadcaster: AztecAddress; // L2 SIPABroadcaster (document field `l2SipaBroadcaster`)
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
  shared: { registry: string };
  versions?: Record<string, { current?: VersionEntry }>;
}
interface VersionEntry {
  portal: string;
  l2Token: string;
  rollupVersion: string;
  enclaveUrl: string;
  l2SipaBroadcaster: string;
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
      l2Token: AztecAddress.fromString(current.l2Token),
      rollupVersion: BigInt(current.rollupVersion),
      enclaveUrl: current.enclaveUrl,
      registry: EthAddress.fromString(doc.shared.registry),
      sipaBroadcaster: AztecAddress.fromString(current.l2SipaBroadcaster),
    },
  };
}

async function readDocument(url: string, fetchFn: typeof fetch): Promise<EnvRegistryDocument> {
  const raw = await fetchRaw(url, fetchFn);
  let doc: EnvRegistryDocument;
  try {
    doc = JSON.parse(raw) as EnvRegistryDocument;
  } catch (err: unknown) {
    throw new Error(`env registry ${url} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (doc?.schemaVersion !== '2') {
    throw new Error(
      `env registry ${url} has unsupported schemaVersion ${JSON.stringify(doc?.schemaVersion)} (want "2").`,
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
