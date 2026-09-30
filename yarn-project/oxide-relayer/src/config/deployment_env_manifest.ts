import { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/foundation/eth-address';

import { readFile } from 'node:fs/promises';

import type { ResolvedDeployment } from './deployment_receipts.js';

/**
 * Reader for an optional `<deployment-env>.v4.json` deployment env manifest
 * (shape: scripts/src/generated/deployment-env-manifest.schema.json). The relayer's own deployment comes from its
 * receipts; the manifest only names other L1-operation deployments on the same rollup version for it to watch.
 */

/** Other manifest deployments to watch, and why the relayer cannot read each other entry that it would watch. */
export interface ResolvedDeploymentEnvManifest {
  historical: ResolvedDeployment[];
  unreadable: string[];
}

/** Inputs for deployment-env-manifest resolution. Tests inject `fetch` to avoid network access. */
export interface ResolveDeploymentEnvManifestOptions {
  deploymentEnvManifestUrl: string;
  /** The receipt deployment: its entry, if listed, is skipped, and its rollup version selects the others. */
  current: ResolvedDeployment;
  fetch?: typeof fetch;
}

interface RawDeployment {
  withdrawalProtocol?: unknown;
  portal?: unknown;
  label?: unknown;
  rollupVersion?: unknown;
  l2Token?: unknown;
  enclaveUrl?: unknown;
  l2Broadcaster?: unknown;
  withdrawalSubsidy?: unknown;
  proverSubsidy?: unknown;
  plainWithdrawalExecutor?: unknown;
  operationExecutor?: unknown;
  fpcFunder?: unknown;
}

interface DeploymentEnvManifestDocument {
  schemaVersion?: unknown;
  deployments?: unknown;
}

/**
 * Fetch `<deployment-env>.v4.json` and select the other entries to watch. Only these entries are parsed. An older
 * entry can lack a field that this relayer reads, and it stays a supported deployment for other consumers.
 */
export async function resolveDeploymentEnvManifest(
  opts: ResolveDeploymentEnvManifestOptions,
): Promise<ResolvedDeploymentEnvManifest> {
  const url = opts.deploymentEnvManifestUrl;
  const entries = await readDocument(url, opts.fetch ?? fetch);
  const portal = opts.current.publicConfig.portal.toString().toLowerCase();
  const rollupVersion = opts.current.publicConfig.rollupVersion.toString();
  const historical: ResolvedDeployment[] = [];
  const unreadable: string[] = [];
  for (const entry of entries) {
    if (
      (typeof entry.portal === 'string' && entry.portal.toLowerCase() === portal) ||
      entry.withdrawalProtocol !== 'l1-operation' ||
      entry.rollupVersion !== rollupVersion
    ) {
      continue;
    }
    try {
      historical.push(parseDeployment(url, entry));
    } catch (err: unknown) {
      unreadable.push(message(err));
    }
  }
  return { historical, unreadable };
}

function nameOf(entry: RawDeployment): string {
  return `${String(entry.label)}:${String(entry.portal)}`;
}

function parseDeployment(url: string, raw: unknown): ResolvedDeployment {
  const entry = (raw ?? {}) as RawDeployment;
  const portal = typeof entry.portal === 'string' ? entry.portal : '(no portal)';
  const label = typeof entry.label === 'string' ? entry.label : '(no label)';
  try {
    return {
      label,
      publicConfig: {
        portal: field(entry, 'portal', v => EthAddress.fromString(v)),
        l2Token: field(entry, 'l2Token', v => AztecAddress.fromStringUnsafe(v)),
        rollupVersion: field(entry, 'rollupVersion', rollupVersionOf),
        enclaveUrl: field(entry, 'enclaveUrl', v => v),
        broadcaster: field(entry, 'l2Broadcaster', v => AztecAddress.fromStringUnsafe(v)),
        withdrawalSubsidy: field(entry, 'withdrawalSubsidy', v => EthAddress.fromString(v)),
        proverSubsidy: field(entry, 'proverSubsidy', v => EthAddress.fromString(v)),
        plainWithdrawalExecutor: field(entry, 'plainWithdrawalExecutor', v => EthAddress.fromString(v)),
        operationExecutor: field(entry, 'operationExecutor', v => EthAddress.fromString(v)),
        fpcFunder: field(entry, 'fpcFunder', v => EthAddress.fromString(v)),
      },
    };
  } catch (err: unknown) {
    throw new Error(`deployment env manifest ${url}: deployment ${portal} (${label}): ${message(err)}`);
  }
}
function rollupVersionOf(value: string): bigint {
  if (!/^[0-9]+$/.test(value)) {
    throw new Error('not a decimal integer');
  }
  return BigInt(value);
}

function field<T>(entry: RawDeployment, key: keyof RawDeployment, convert: (value: string) => T): T {
  const value = entry[key];
  if (typeof value !== 'string') {
    throw new Error(`${key} missing`);
  }
  try {
    return convert(value);
  } catch (err: unknown) {
    throw new Error(`${key} ${JSON.stringify(value)}: ${message(err)}`);
  }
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
  const entries = doc.deployments as RawDeployment[];
  rejectDuplicates(url, entries);
  return entries;
}

function rejectDuplicates(url: string, entries: RawDeployment[]): void {
  const byPortal = new Map<string, RawDeployment>();
  const byLabel = new Map<string, RawDeployment>();
  for (const entry of entries) {
    const portal = typeof entry.portal === 'string' ? entry.portal.toLowerCase() : undefined;
    const label = typeof entry.label === 'string' ? entry.label : undefined;
    const samePortal = portal === undefined ? undefined : byPortal.get(portal);
    if (samePortal) {
      throw new Error(
        `deployment env manifest ${url} has two deployments with portal ${portal}: ${nameOf(samePortal)} and ${nameOf(entry)}.`,
      );
    }
    const sameLabel = label === undefined ? undefined : byLabel.get(label);
    if (sameLabel) {
      throw new Error(
        `deployment env manifest ${url} has two deployments with label ${label}: ${nameOf(sameLabel)} and ${nameOf(entry)}.`,
      );
    }
    if (portal !== undefined) {
      byPortal.set(portal, entry);
    }
    if (label !== undefined) {
      byLabel.set(label, entry);
    }
  }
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
