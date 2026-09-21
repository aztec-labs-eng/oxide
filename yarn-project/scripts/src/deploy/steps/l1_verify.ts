import { REGISTRATION_QUOTE, REGISTRATION_SWAP_MAX_SLIPPAGE_BPS } from '@oxide/deploy-lib/deployment_env_profile.js';
import type { RefundVerifiers, VersionState } from '@oxide/deploy-lib/state.js';
import {
  AccountMetadataControllerAbi,
  DEPOSIT_SWEEP_FEE,
  DepositSubsidyAbi,
  METADATA_UPDATE_SWEEP_FEE,
  OxidePortalAbi,
  PlainWithdrawalExecutorAbi,
  ProverSubsidyAbi,
  REGISTRATION_SWEEP_FEE,
  SipaIntent,
  UpdateMetadataSIPAAbi,
  WithdrawalSubsidyAbi,
  readBlessedIntent,
  readRegistrationController,
  readRegistrationFee,
  readRegistrationMin,
  readSIPAImplementation,
  readSipaPlumbing,
} from '@oxide/l1-contracts';
import { RegistrationControllerAbi } from '@oxide/l1-contracts/artifacts.js';

import { type Address, type PublicClient, zeroAddress } from 'viem';

import { ZERO_ADDRESS } from '../../lib/deployment_env_manifest.js';

export interface VerifyManifest {
  portal?: string;
  depositSubsidy?: string;
  withdrawalSubsidy?: string;
  proverSubsidy?: string;
  plainWithdrawalExecutor?: string;
  operationExecutor?: string;
  firstProverProofSubmitter?: string;
  fpcFunder?: string;
  depositSIPAImplementation?: string;
  registrationSIPAImplementation?: string;
  updateMetadataSIPAImplementation?: string;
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

const REFUND_VERIFIER_SOURCES: Record<'frozenNotes' | 'frozenDeposit' | 'unprocessedDeposit', string> = {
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
    ['depositSubsidy', 'src/periphery/DepositSubsidy.sol:DepositSubsidy'],
    ['withdrawalSubsidy', 'src/periphery/WithdrawalSubsidy.sol:WithdrawalSubsidy'],
    ['proverSubsidy', 'src/periphery/ProverSubsidy.sol:ProverSubsidy'],
    ['plainWithdrawalExecutor', 'src/periphery/PlainWithdrawalExecutor.sol:PlainWithdrawalExecutor'],
    ['operationExecutor', 'src/periphery/OperationExecutor.sol:OperationExecutor'],
    ['firstProverProofSubmitter', 'src/periphery/FirstProverProofSubmitter.sol:FirstProverProofSubmitter'],
    [
      'fpcFunder',
      chainId === '1'
        ? 'src/periphery/fpc_funder/FPCFunderDAI.sol:FPCFunderDAI'
        : 'test/mocks/FPCFunderTestnet.sol:FPCFunderTestnet',
    ],
    ['depositSIPAImplementation', 'src/periphery/DepositSIPA.sol:DepositSIPA'],
    ['registrationSIPAImplementation', 'src/periphery/RegistrationSIPA.sol:RegistrationSIPA'],
    ['updateMetadataSIPAImplementation', 'src/periphery/UpdateMetadataSIPA.sol:UpdateMetadataSIPA'],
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

/** What a version's deploy claims it blessed, checked back against the chain by {@link assertImplementationsBlessed}. */
export interface BlessedImplementations {
  sipaFactory: Address;
  /** The Portal this deploy stood up; the key the factory files each implementation under, written once. */
  portal: Address;
  depositSIPAImplementation: Address;
  registrationSIPAImplementation: Address;
  updateMetadataSIPAImplementation?: Address;
  /** The environment's NameRegistry, read for the controller whose fee schedule this version's registration
   *  implementation has to fit inside. */
  nameRegistry: Address;
}

/**
 * Read back what the broadcast actually left on chain: both implementations blessed under the right intent, filed
 * as this Portal's pair, and each carrying that portal and its own intent's sweep fee.
 *
 * Worth a separate check because a silent failure here is invisible until a payer's money is already at a SIPA:
 * an unblessed implementation still deploys clones, and what those clones lose depends on the intent. A deposit
 * clone still bridges — the Portal admits it — but `DepositSubsidy.sweepForSubsidy` refuses it, so it earns
 * no subsidy and a relayer has to sweep it unpaid. A registration clone settles nothing at all: the controller refuses
 * a caller the factory does not bless, which reverts the sweep and leaves the deposit sitting on L1. Throws on the
 * first mismatch rather than warning — this runs after the addresses are recorded, so the operator needs to know
 * before anyone resolves against it.
 */
export async function assertImplementationsBlessed(
  publicClient: PublicClient,
  expected: BlessedImplementations,
): Promise<void> {
  const pairs: Array<[SipaIntent, Address]> = [
    [SipaIntent.Deposit, expected.depositSIPAImplementation],
    [SipaIntent.Registration, expected.registrationSIPAImplementation],
  ];

  if (expected.updateMetadataSIPAImplementation) {
    pairs.push([SipaIntent.UpdateMetadata, expected.updateMetadataSIPAImplementation]);
  }

  const expectedFee = new Map([
    [SipaIntent.Deposit, DEPOSIT_SWEEP_FEE],
    [SipaIntent.Registration, REGISTRATION_SWEEP_FEE],
    [SipaIntent.UpdateMetadata, METADATA_UPDATE_SWEEP_FEE],
  ]);

  let registrationRelayerFee = 0n;
  for (const [intent, implementation] of pairs) {
    const blessed = await readBlessedIntent(publicClient, expected.sipaFactory, implementation);
    if (blessed !== intent) {
      throw new Error(
        `SIPAFactory ${expected.sipaFactory} records ${implementation} as intent ${SipaIntent[blessed] ?? blessed}, ` +
          `expected ${SipaIntent[intent]}. Clones of it earn no deposit subsidy, and a registration clone cannot ` +
          `settle at all.`,
      );
    }
    const { portal, depositFee } = await readSipaPlumbing(publicClient, implementation);
    assertSameAddress('portal', implementation, portal, expected.portal);
    // The fee is a constructor argument rather than an ABI member, so a deployer supplying the wrong one is only
    // catchable here. It is also what the subsidy quotes against, so drift under-pays or over-pays every sweep.
    if (depositFee !== expectedFee.get(intent)) {
      throw new Error(
        `${SipaIntent[intent]} implementation ${implementation} pins a sweep fee of ${depositFee}, ` +
          `expected ${expectedFee.get(intent)}.`,
      );
    }
    if (intent === SipaIntent.Registration) {
      registrationRelayerFee = depositFee;
    }
  }

  const [deposit, registration] = await Promise.all([
    readSIPAImplementation(publicClient, expected.sipaFactory, expected.portal, SipaIntent.Deposit),
    readSIPAImplementation(publicClient, expected.sipaFactory, expected.portal, SipaIntent.Registration),
  ]);
  assertSameAddress(
    `deposit implementation for portal ${expected.portal}`,
    expected.sipaFactory,
    deposit,
    expected.depositSIPAImplementation,
  );
  assertSameAddress(
    `registration implementation for portal ${expected.portal}`,
    expected.sipaFactory,
    registration,
    expected.registrationSIPAImplementation,
  );

  if (expected.updateMetadataSIPAImplementation) {
    const implementation = await readSIPAImplementation(
      publicClient,
      expected.sipaFactory,
      expected.portal,
      SipaIntent.UpdateMetadata,
    );
    assertSameAddress(
      'metadata update implementation',
      expected.sipaFactory,
      implementation,
      expected.updateMetadataSIPAImplementation,
    );
    const nameRegistry = await publicClient.readContract({
      address: expected.updateMetadataSIPAImplementation,
      abi: UpdateMetadataSIPAAbi,
      functionName: 'NAME_REGISTRY',
    });
    assertSameAddress(
      'metadata update name registry',
      expected.updateMetadataSIPAImplementation,
      nameRegistry,
      expected.nameRegistry,
    );
    const controller = await readRegistrationController(publicClient, expected.nameRegistry);
    const factory = await publicClient.readContract({
      address: controller,
      abi: RegistrationControllerAbi,
      functionName: 'SIPA_FACTORY',
    });
    assertSameAddress('metadata controller factory', controller, factory, expected.sipaFactory);
    await publicClient.readContract({
      address: controller,
      abi: AccountMetadataControllerAbi,
      functionName: 'metadataUpdateDigest',
      args: ['0x', zeroAddress],
    });
  }
  await assertRegistrationFeeCoversRelayer(publicClient, expected, registrationRelayerFee);
}

/**
 * The registration fee schedule and the registration implementation's relayer cut are set in different places — the
 * fee in the environment-level controller, the cut in this version's implementation — and one has to clear the
 * other or every registration under that schedule reverts inside `RegistrationController._checkPayment`. Nothing
 * on chain ties them, so the version deploy is where the pair first exists to be compared.
 *
 * `relayerFee` is the figure the loop above already read off the registration implementation, so this compares the
 * controller against what is actually on chain rather than against the constant it was expected to carry.
 *
 * A controller can still be rolled out from under this later; that is what the runtime check in the controller is
 * for. This one catches the common case, where the deploy leaves the two disagreeing from the start.
 */
async function assertRegistrationFeeCoversRelayer(
  publicClient: PublicClient,
  expected: BlessedImplementations,
  relayerFee: bigint,
): Promise<void> {
  const controller = await readRegistrationController(publicClient, expected.nameRegistry);
  if (controller.toLowerCase() === ZERO_ADDRESS) {
    console.error(
      `  NOTE: NameRegistry ${expected.nameRegistry} blesses no registration controller — skipping the ` +
        'registration fee check.',
    );
    return;
  }
  const registrationFee = await readRegistrationFee(publicClient, controller);
  if (registrationFee < relayerFee) {
    throw new Error(
      `RegistrationController ${controller} charges ${registrationFee} but the registration implementation ` +
        `${expected.registrationSIPAImplementation} pays its relayer ${relayerFee}. The relayer's cut comes out ` +
        'of the registration fee, so every registration on this schedule would revert. Redeploy the controller ' +
        'with --registration-fee at or above the relayer cut.',
    );
  }
  await assertQuoteClearsFloorAfterSwap(publicClient, controller, registrationFee);
}

/**
 * A registration funded in USDC or USDT is swapped into DAI before the controller checks the floor, and the swap
 * accepts a loss of up to `REGISTRATION_SWAP_MAX_SLIPPAGE_BPS`. The quote the UI shows has to clear the floor even
 * after that loss, or a payer who sends exactly the quoted figure in a stablecoin is refused.
 */
async function assertQuoteClearsFloorAfterSwap(
  publicClient: PublicClient,
  controller: Address,
  registrationFee: bigint,
): Promise<void> {
  const registrationMin = await readRegistrationMin(publicClient, controller);
  const floor = registrationMin + registrationFee;
  const worstCaseSettled = (REGISTRATION_QUOTE * (10_000n - REGISTRATION_SWAP_MAX_SLIPPAGE_BPS)) / 10_000n;
  if (worstCaseSettled < floor) {
    throw new Error(
      `RegistrationController ${controller} has a floor of ${floor} (min ${registrationMin} plus fee ` +
        `${registrationFee}), but the quote ${REGISTRATION_QUOTE} settles to as little as ${worstCaseSettled} ` +
        'after the stablecoin swap. A payer who sends the quoted figure in USDC or USDT would be refused. Lower ' +
        'the schedule or raise REGISTRATION_QUOTE.',
    );
  }
}

function assertSameAddress(what: string, on: Address, actual: Address, expected: Address): void {
  if (actual.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(`${on} reports ${what} ${actual}, expected ${expected}.`);
  }
}

/** The recorded L1 tuple's chain bindings: what each recorded address must say about the others. */
export interface TupleBindings {
  portal: string;
  depositSubsidy: string;
  plainWithdrawalExecutor?: string;
  withdrawalSubsidy?: string;
  proverSubsidy?: string;
  fpcFunder: string;
  verifiers: { frozenNotes: string; frozenDeposit: string; unprocessedDeposit: string };
}

/**
 * Code at a recorded address does not show that the contract belongs to this tuple. These reads do: the portal's
 * immutables name the recorded funder and verifiers, the deposit subsidy and the prover subsidy are bound
 * to the portal, the plain withdrawal executor is bound to it, and the withdrawal subsidy pays only that executor.
 * A mismatch names the binding and both addresses.
 */
export async function assertTupleBindings(client: PublicClient, t: TupleBindings): Promise<void> {
  const read = (address: string, abi: unknown, functionName: string, args: unknown[] = []): Promise<unknown> =>
    client.readContract({ address: address as Address, abi, functionName, args } as never);
  const checks: Array<[string, () => Promise<unknown>, string]> = [
    ['portal.FPC_FUNDER', () => read(t.portal, OxidePortalAbi, 'FPC_FUNDER'), t.fpcFunder],
    [
      'portal.FROZEN_NOTES_REFUND_VERIFIER',
      () => read(t.portal, OxidePortalAbi, 'FROZEN_NOTES_REFUND_VERIFIER'),
      t.verifiers.frozenNotes,
    ],
    [
      'portal.FROZEN_DEPOSIT_REFUND_VERIFIER',
      () => read(t.portal, OxidePortalAbi, 'FROZEN_DEPOSIT_REFUND_VERIFIER'),
      t.verifiers.frozenDeposit,
    ],
    [
      'portal.UNPROCESSED_DEPOSIT_REFUND_VERIFIER',
      () => read(t.portal, OxidePortalAbi, 'UNPROCESSED_DEPOSIT_REFUND_VERIFIER'),
      t.verifiers.unprocessedDeposit,
    ],
    ['depositSubsidy.PORTAL', () => read(t.depositSubsidy, DepositSubsidyAbi, 'PORTAL'), t.portal],
    ...(t.plainWithdrawalExecutor
      ? [
          [
            'plainWithdrawalExecutor.PORTAL',
            () => read(t.plainWithdrawalExecutor!, PlainWithdrawalExecutorAbi, 'PORTAL'),
            t.portal,
          ] as [string, () => Promise<unknown>, string],
        ]
      : []),
    ...(t.withdrawalSubsidy && t.plainWithdrawalExecutor
      ? [
          [
            'withdrawalSubsidy.EXECUTOR',
            () => read(t.withdrawalSubsidy!, WithdrawalSubsidyAbi, 'EXECUTOR'),
            t.plainWithdrawalExecutor,
          ] as [string, () => Promise<unknown>, string],
        ]
      : []),
    ...(t.proverSubsidy
      ? [
          ['proverSubsidy.PORTAL', () => read(t.proverSubsidy!, ProverSubsidyAbi, 'PORTAL'), t.portal] as [
            string,
            () => Promise<unknown>,
            string,
          ],
        ]
      : []),
  ];
  for (const [name, readBinding, expected] of checks) {
    let actual: string;
    try {
      actual = String(await readBinding());
    } catch (err: unknown) {
      throw new Error(`recorded tuple: ${name} could not be read (${(err as Error).message}); expected ${expected}.`);
    }
    if (actual.toLowerCase() !== expected.toLowerCase()) {
      throw new Error(
        `recorded tuple: ${name} is ${actual}, but the record says ${expected}. The record and the chain disagree.`,
      );
    }
  }
}

/**
 * The addresses an earlier `01-l1` run recorded for this version; the withdrawal subsidy is absent while its
 * broadcast is not.
 */
export interface RecordedTuple {
  portal: string;
  depositSubsidy: string;
  withdrawalSubsidy?: string;
  proverSubsidy?: string;
  plainWithdrawalExecutor: string;
  operationExecutor: string;
  firstProverProofSubmitter: string;
  fpcFunder: string;
  depositSIPAImplementation: string;
  registrationSIPAImplementation: string;
  updateMetadataSIPAImplementation?: string;
  verifiers: RefundVerifiers;
}

/** The blessing a recorded version expects on the SIPA factory of its deployment env. */
export function recordedBlessing(
  tuple: RecordedTuple,
  sipaFactory: Address,
  nameRegistry: Address,
): BlessedImplementations {
  return {
    sipaFactory,
    portal: tuple.portal as Address,
    depositSIPAImplementation: tuple.depositSIPAImplementation as Address,
    registrationSIPAImplementation: tuple.registrationSIPAImplementation as Address,
    updateMetadataSIPAImplementation: tuple.updateMetadataSIPAImplementation as Address | undefined,
    nameRegistry,
  };
}

/**
 * A version recorded before the metadata implementation was bound on a SIPA factory that knows two intents. This
 * code cannot read or write a third binding on that factory, so it refuses the record; the version's own commit can
 * complete it, and a new version label can carry the metadata implementation.
 */
export function assertRecordSupportsMetadata(version: string, recorded: RecordedTuple): void {
  if (!recorded.updateMetadataSIPAImplementation) {
    throw new Error(
      `'${version}' was recorded before the metadata implementation: portal ${recorded.portal} names no ` +
        'updateMetadataSIPAImplementation, and this code cannot bind one on a two-intent SIPA factory. Rerun the ' +
        "version from its recorded commit (the snapshot's gitSha), or deploy a new version label.",
    );
  }
}

/**
 * The recorded tuple, or undefined while no portal is recorded. A recorded portal with any other address missing is
 * a partial record the code cannot complete on its own; the operator redeploys with `--force`.
 */
export async function readRecordedTuple(state: VersionState): Promise<RecordedTuple | undefined> {
  const [
    portal,
    depositSubsidy,
    withdrawalSubsidy,
    proverSubsidy,
    plainWithdrawalExecutor,
    operationExecutor,
    firstProverProofSubmitter,
    fpcFunder,
    depositSIPAImplementation,
    registrationSIPAImplementation,
    updateMetadataSIPAImplementation,
    verifiers,
  ] = await Promise.all([
    state.getPortal(),
    state.getDepositSubsidy(),
    state.getWithdrawalSubsidy(),
    state.getProverSubsidy(),
    state.getPlainWithdrawalExecutor(),
    state.getOperationExecutor(),
    state.getFirstProverProofSubmitter(),
    state.getFpcFunder(),
    state.getDepositSIPAImplementation(),
    state.getRegistrationSIPAImplementation(),
    state.getUpdateMetadataSIPAImplementation(),
    state.getVerifiers(),
  ]);
  if (!portal) {
    return undefined;
  }
  const required = {
    depositSubsidy,
    plainWithdrawalExecutor,
    operationExecutor,
    firstProverProofSubmitter,
    fpcFunder,
    depositSIPAImplementation,
    registrationSIPAImplementation,
    verifiers,
  };
  const missing = Object.entries(required)
    .filter(([, value]) => value === undefined)
    .map(([name]) => name);
  if (missing.length) {
    throw new Error(
      `'${state.version}' records portal ${portal} but no ${missing.join(', ')}. The record is partial; ` +
        'check the chain for what landed, then re-run with --force to redeploy the tuple.',
    );
  }
  return {
    portal,
    withdrawalSubsidy,
    proverSubsidy,
    plainWithdrawalExecutor: plainWithdrawalExecutor!,
    depositSubsidy: depositSubsidy!,
    operationExecutor: operationExecutor!,
    firstProverProofSubmitter: firstProverProofSubmitter!,
    fpcFunder: fpcFunder!,
    depositSIPAImplementation: depositSIPAImplementation!,
    registrationSIPAImplementation: registrationSIPAImplementation!,
    ...(updateMetadataSIPAImplementation ? { updateMetadataSIPAImplementation } : {}),
    verifiers: verifiers!,
  };
}
