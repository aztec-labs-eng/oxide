import { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/foundation/eth-address';

import { readFile } from 'node:fs/promises';
import path from 'node:path';

export interface EnvManifestPublicConfig {
  chainId: bigint;
  /** Aztec Registry for the selected rollup deployment. */
  aztecRegistry: EthAddress;
  portal: EthAddress;
  l2Token: AztecAddress;
  rollupVersion: bigint;
  enclaveUrl: string;
  /** Oxide AccountRegistry. Kept as `registry` internally because deposit resolution uses it. */
  registry: EthAddress;
  sipaBroadcaster: AztecAddress;
  depositSubsidyManager: EthAddress;
  withdrawalSubsidyManager: EthAddress;
  operationExecutor: EthAddress;
  fpcFunder: EthAddress;
}

export interface ResolvedEnvManifest {
  selectedVersion: string;
  selectedVersionId: string;
  deploymentId: string;
  publicConfig: EnvManifestPublicConfig;
}

export interface ResolveEnvManifestOptions {
  /** URL or local path of <env>.json. */
  envManifestUrl: string;
  version: string;
  fetch?: typeof fetch;
}

interface EnvironmentDocument {
  schemaVersion?: unknown;
  environmentId?: string;
  tier?: 'development' | 'testnet' | 'production';
  current?: Record<string, string>;
}

interface ReleaseDocument {
  schemaVersion?: unknown;
  versionId?: string;
  network?: string;
}

interface DeploymentDocument {
  schemaVersion?: unknown;
  versionId?: string;
  chainId: string;
  registry: string;
  rollupVersion: string;
  resolver: { accountRegistry: string; sipaBroadcaster: string };
  l1Contracts: {
    portal: string;
    depositSubsidyManager: string;
    withdrawalSubsidyManager: string;
    operationExecutor: string;
    fpcFunder: string;
  };
  l2Contracts: { oxideToken: string };
  tee: { rpcUrl: string };
}

function versionIdForVersion(version: string): string {
  if (!/^v[1-9][0-9]*$/.test(version)) {
    throw new Error(`manifest version ID must be vN, got '${version}'`);
  }
  return version;
}

function releaseNetwork(tier: unknown): 'mainnet' | 'testnet' {
  if (tier === 'production') {
    return 'mainnet';
  }
  if (tier === 'development' || tier === 'testnet') {
    return 'testnet';
  }
  throw new Error(`environment manifest tier must be development, testnet, or production, got ${JSON.stringify(tier)}`);
}

export async function resolveEnvManifest(opts: ResolveEnvManifestOptions): Promise<ResolvedEnvManifest> {
  const fetchFn = opts.fetch ?? fetch;
  const environment = await readJson<EnvironmentDocument>(opts.envManifestUrl, fetchFn, 'environment');
  requireSchemaV5(environment, opts.envManifestUrl);
  const environmentId = required(environment.environmentId, 'environmentId', opts.envManifestUrl);
  const versionId = versionIdForVersion(opts.version);
  const deploymentId = environment.current?.[versionId];
  if (!deploymentId) {
    const available =
      Object.keys(environment.current ?? {})
        .sort()
        .join(', ') || '(none)';
    throw new Error(
      `environment manifest ${opts.envManifestUrl} has no current.${versionId} (available versions: ${available})`,
    );
  }

  const network = releaseNetwork(environment.tier);
  const releaseUrl = siblingDocument(opts.envManifestUrl, `releases/${network}/${versionId}.json`);
  const release = await readJson<ReleaseDocument>(releaseUrl, fetchFn, 'release');
  requireSchemaV5(release, releaseUrl);
  if (release.versionId !== versionId || release.network !== network) {
    throw new Error(
      `release ${releaseUrl} names ${JSON.stringify(release.network)}/${JSON.stringify(release.versionId)}, ` +
        `expected ${network}/${versionId}`,
    );
  }

  const deploymentUrl = siblingDocument(opts.envManifestUrl, `deployments/${environmentId}/${deploymentId}.json`);
  const deployment = await readJson<DeploymentDocument>(deploymentUrl, fetchFn, 'deployment');
  requireSchemaV5(deployment, deploymentUrl);
  if (deployment.versionId !== versionId) {
    throw new Error(
      `deployment ${deploymentUrl} names versionId ${JSON.stringify(deployment.versionId)}, expected ${versionId}`,
    );
  }

  return {
    selectedVersion: opts.version,
    selectedVersionId: versionId,
    deploymentId,
    publicConfig: {
      chainId: BigInt(deployment.chainId),
      aztecRegistry: EthAddress.fromString(deployment.registry),
      portal: EthAddress.fromString(deployment.l1Contracts.portal),
      l2Token: AztecAddress.fromStringUnsafe(deployment.l2Contracts.oxideToken),
      rollupVersion: BigInt(deployment.rollupVersion),
      enclaveUrl: deployment.tee.rpcUrl,
      registry: EthAddress.fromString(deployment.resolver.accountRegistry),
      sipaBroadcaster: AztecAddress.fromStringUnsafe(deployment.resolver.sipaBroadcaster),
      depositSubsidyManager: EthAddress.fromString(deployment.l1Contracts.depositSubsidyManager),
      withdrawalSubsidyManager: EthAddress.fromString(deployment.l1Contracts.withdrawalSubsidyManager),
      operationExecutor: EthAddress.fromString(deployment.l1Contracts.operationExecutor),
      fpcFunder: EthAddress.fromString(deployment.l1Contracts.fpcFunder),
    },
  };
}

function siblingDocument(environmentUrl: string, relative: string): string {
  if (
    environmentUrl.startsWith('http://') ||
    environmentUrl.startsWith('https://') ||
    environmentUrl.startsWith('file://')
  ) {
    return new URL(relative, environmentUrl).toString();
  }
  return path.resolve(path.dirname(environmentUrl), relative);
}

function requireSchemaV5(document: { schemaVersion?: unknown }, url: string): void {
  if (document?.schemaVersion !== '5') {
    throw new Error(
      `manifest ${url} has unsupported schemaVersion ${JSON.stringify(document?.schemaVersion)} (want "5")`,
    );
  }
}

function required(value: string | undefined, field: string, url: string): string {
  if (!value) {
    throw new Error(`manifest ${url} is missing ${field}`);
  }
  return value;
}

async function readJson<T>(url: string, fetchFn: typeof fetch, kind: string): Promise<T> {
  const raw = await fetchRaw(url, fetchFn);
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    throw new Error(`manifest ${kind} ${url} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function fetchRaw(url: string, fetchFn: typeof fetch): Promise<string> {
  if (url.startsWith('file://')) {
    return readFile(new URL(url), 'utf8');
  }
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    return readFile(url, 'utf8');
  }
  const response = await fetchFn(url);
  if (!response.ok) {
    throw new Error(`env manifest fetch ${url} returned HTTP ${response.status}`);
  }
  return response.text();
}
