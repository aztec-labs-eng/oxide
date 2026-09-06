import type { Deployment, SharedConfig } from './deployment_env_manifest.js';

export const FIXTURE_NOW = '2026-09-03T21:00:00.000Z';
export const addr = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;
export const field = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;

export function shared(): SharedConfig {
  return {
    chainId: '11155111',
    nameRegistry: addr(0x101),
    accountMetadataRegistry: addr(0x102),
    paymaster: addr(0x103),
    accountFactory: addr(0x104),
    resolverProofVerifier: addr(0x105),
    depositFeeStore: addr(0x106),
    entryPoint: addr(0x107),
    sipaFactory: addr(0x108),
    sipaResolver: addr(0x109),
    namePortal: addr(0x10f),
    zkTranscriptLib: addr(0x10a),
    token: addr(0x10b),
    certManager: addr(0x10c),
    nitroValidator: addr(0x10d),
    ensDomain: 'oxide.eth',
    ensNode: field(0x10e),
    resolverGatewayUrl: 'https://gateway.example/{sender}/{data}',
    accountServiceUrl: 'https://account.example',
  };
}

export function deployment(label: string, portalNumber: number, overrides: Partial<Deployment> = {}): Deployment {
  return {
    portal: addr(portalNumber),
    label,
    deployedAt: FIXTURE_NOW,
    updatedAt: FIXTURE_NOW,
    gitSha: 'a'.repeat(40),
    rollupVersion: '1821665230',
    pool: addr(portalNumber + 1),
    l2Token: field(portalNumber + 2),
    l2SipaBroadcaster: field(portalNumber + 3),
    enclaveUrl: `https://${label}.example/rpc`,
    pcr0: 'b'.repeat(96),
    frozenNotesRefundVerifier: addr(0x21),
    frozenDepositRefundVerifier: addr(0x22),
    unprocessedDepositRefundVerifier: addr(0x23),
    frozenNotesRefundVkSha256: 'c'.repeat(64),
    frozenDepositRefundVkSha256: 'd'.repeat(64),
    unprocessedDepositRefundVkSha256: 'e'.repeat(64),
    depositSubsidyManager: addr(0x24),
    withdrawalSubsidyManager: addr(0x25),
    operationExecutor: addr(0x26),
    fpcFunder: addr(0x27),
    fpcBeneficiary: field(0x28),
    fpcBeneficiarySalt: field(0x29),
    ...shared(),
    ...overrides,
  };
}
