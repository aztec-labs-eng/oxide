import type { Address } from 'viem';

import { type DeploymentManifest, type PortalTokens, parseManifest } from './deployment_manifest.js';

export const MANIFEST_URL = 'https://manifests.example/dev.v4.json';
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as Address;
export const L2_TOKEN = '0x1111111111111111111111111111111111111111111111111111111111111111';
export const PORTAL = '0x0000000000000000000000000000000000000101' as Address;
export const TOKEN = '0x0000000000000000000000000000000000000102' as Address;
export const SIPA_FACTORY = '0x0000000000000000000000000000000000000103' as Address;
export const ACCOUNT_FACTORY = '0x0000000000000000000000000000000000000104' as Address;
export const NAME_REGISTRY = '0x0000000000000000000000000000000000000105' as Address;
export const DEPOSIT_SUBSIDY = '0x0000000000000000000000000000000000000106' as Address;
export const WITHDRAWAL_SUBSIDY = '0x0000000000000000000000000000000000000107' as Address;
export const PROVER_SUBSIDY = '0x0000000000000000000000000000000000000108' as Address;
export const FPC_FUNDER = '0x0000000000000000000000000000000000000109' as Address;

export function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    portal: PORTAL,
    label: 'v1',
    chainId: '11155111',
    token: TOKEN,
    sipaFactory: SIPA_FACTORY,
    accountFactory: ACCOUNT_FACTORY,
    nameRegistry: NAME_REGISTRY,
    depositSubsidy: DEPOSIT_SUBSIDY,
    withdrawalSubsidy: WITHDRAWAL_SUBSIDY,
    proverSubsidy: PROVER_SUBSIDY,
    fpcFunder: FPC_FUNDER,
    l2Token: L2_TOKEN,
    rollupVersion: '3',
    ...overrides,
  };
}

export function manifestDocument(deployments: unknown[]): unknown {
  return { schemaVersion: '4', deployments };
}

export function manifestOf(deployments: Record<string, unknown>[]): DeploymentManifest {
  return parseManifest(MANIFEST_URL, manifestDocument(deployments));
}

export function portalTokensOf(manifest: DeploymentManifest, overrides: Record<string, Address> = {}): PortalTokens {
  return new Map(
    manifest.deployments.map(deployment => [deployment.portal, overrides[deployment.portal] ?? deployment.token]),
  );
}

export function blockData(blockNumber: number, timestamp = 0) {
  return { header: { globalVariables: { blockNumber, timestamp: BigInt(timestamp) } } };
}
