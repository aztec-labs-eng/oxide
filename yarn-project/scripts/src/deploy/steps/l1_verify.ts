export interface VerifyManifest {
  portal?: string;
  pool?: string;
  depositSubsidyManager?: string;
  withdrawalSubsidyManager?: string;
  operationExecutor?: string;
  firstProverProofSubmitter?: string;
  fpcFunder?: string;
  frozenNotes?: string;
  frozenDeposit?: string;
  unprocessedDeposit?: string;
}

export type VerifyField = keyof VerifyManifest;

export interface VerifyTarget {
  field: VerifyField;
  address: string;
  contract: string;
  flags: string[];
  skip?: string;
}

const LIBRARY_ENTRY = /^([^:]+):([^:]+):(0x[0-9a-fA-F]{40})$/;

export const REFUND_VERIFIER_SOURCES: Record<'frozenNotes' | 'frozenDeposit' | 'unprocessedDeposit', string> = {
  frozenNotes: 'src/generated/FrozenNotesRefundVerifier.sol',
  frozenDeposit: 'src/generated/FrozenDepositRefundVerifier.sol',
  unprocessedDeposit: 'src/generated/UnprocessedDepositRefundVerifier.sol',
};

export function linkedLibraries(broadcastRecord: unknown): string[] {
  if (typeof broadcastRecord !== 'object' || broadcastRecord === null) {
    return [];
  }
  const libraries = (broadcastRecord as { libraries?: unknown }).libraries;
  if (!Array.isArray(libraries)) {
    return [];
  }
  return libraries.filter((entry): entry is string => typeof entry === 'string' && LIBRARY_ENTRY.test(entry));
}

export function verifyTargets(chainId: string, manifest: VerifyManifest, libraries: readonly string[]): VerifyTarget[] {
  const plain: Array<[VerifyField, string]> = [
    ['portal', 'src/core/OxidePortal.sol:OxidePortal'],
    ['pool', 'src/periphery/Pool.sol:Pool'],
    ['depositSubsidyManager', 'src/periphery/DepositSubsidyManager.sol:DepositSubsidyManager'],
    ['withdrawalSubsidyManager', 'src/periphery/WithdrawalSubsidyManager.sol:WithdrawalSubsidyManager'],
    ['operationExecutor', 'src/periphery/OperationExecutor.sol:OperationExecutor'],
    ['firstProverProofSubmitter', 'src/periphery/FirstProverProofSubmitter.sol:FirstProverProofSubmitter'],
    [
      'fpcFunder',
      chainId === '1'
        ? 'src/periphery/fpc_funder/FPCFunderDAI.sol:FPCFunderDAI'
        : 'test/mocks/FPCFunderTestnet.sol:FPCFunderTestnet',
    ],
  ];
  const targets: VerifyTarget[] = [];
  for (const [field, contract] of plain) {
    const address = manifest[field];
    if (address) {
      targets.push({ field, address, contract, flags: ['--guess-constructor-args'] });
    }
  }
  for (const [field, source] of Object.entries(REFUND_VERIFIER_SOURCES) as Array<
    [keyof typeof REFUND_VERIFIER_SOURCES, string]
  >) {
    const address = manifest[field];
    if (!address) {
      continue;
    }
    const linked = libraries.filter(entry => entry.startsWith(`${source}:`));
    const target: VerifyTarget = {
      field,
      address,
      contract: `${source}:HonkVerifier`,
      flags: linked.flatMap(entry => ['--libraries', entry]),
    };
    if (linked.length === 0) {
      target.skip =
        `no linked library recorded for ${source}; re-run --verify on the machine that broadcast, or pass ` +
        `--libraries ${source}:RelationsLib:<address> by hand.`;
    }
    targets.push(target);
  }
  return targets;
}
