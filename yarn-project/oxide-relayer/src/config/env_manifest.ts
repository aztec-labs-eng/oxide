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
  selectedReleaseId: string;
  deploymentId: string;
  publicConfig: EnvManifestPublicConfig;
}

export interface ResolveEnvManifestOptions {
  /** URL or local path of environments/<env>/environment.json. */
  envManifestUrl: string;
  version: string;
  fetch?: typeof fetch;
}

interface EnvironmentDocument {
  schemaVersion?: unknown;
  current?: Record<string, string>;
}

interface DeploymentDocument {
  schemaVersion?: unknown;
  releaseId?: string;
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

function releaseIdForVersion(version: string): string {
  return version.startsWith('oxide-') ? version : `oxide-${version}`;
}

export async function resolveEnvManifest(opts: ResolveEnvManifestOptions): Promise<ResolvedEnvManifest> {
  const fetchFn = opts.fetch ?? fetch;
  const environment = await readJson<EnvironmentDocument>(opts.envManifestUrl, fetchFn, 'environment');
  requireSchemaV4(environment, opts.envManifestUrl);
  const releaseId = releaseIdForVersion(opts.version);
  const deploymentId = environment.current?.[releaseId];
  if (!deploymentId) {
    const available =
      Object.keys(environment.current ?? {})
        .sort()
        .join(', ') || '(none)';
    throw new Error(
      `environment manifest ${opts.envManifestUrl} has no current.${releaseId} (available releases: ${available})`,
    );
  }

  const deploymentUrl = siblingDocument(opts.envManifestUrl, `deployments/${deploymentId}.json`);
  const deployment = await readJson<DeploymentDocument>(deploymentUrl, fetchFn, 'deployment');
  requireSchemaV4(deployment, deploymentUrl);
  if (deployment.releaseId !== releaseId) {
    throw new Error(
      `deployment ${deploymentUrl} names releaseId ${JSON.stringify(deployment.releaseId)}, expected ${releaseId}`,
    );
  }

  return {
    selectedVersion: opts.version,
    selectedReleaseId: releaseId,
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

function requireSchemaV4(document: { schemaVersion?: unknown }, url: string): void {
  if (document?.schemaVersion !== '4') {
    throw new Error(
      `manifest ${url} has unsupported schemaVersion ${JSON.stringify(document?.schemaVersion)} (want "4")`,
    );
  }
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
