import type { VersionState } from '@oxide/deploy-lib/state.js';
import { DEPOSIT_SWEEP_FEE, METADATA_UPDATE_SWEEP_FEE, REGISTRATION_SWEEP_FEE, SipaIntent } from '@oxide/l1-contracts';

import { describe, expect, it } from '@jest/globals';

import {
  type RecordedTuple,
  assertImplementationsBlessed,
  linkedLibraries,
  readRecordedTuple,
  recordedBlessing,
  verifyTargets,
} from './l1_verify.js';

const LIB = '0x5fbdb2315678afecb367f032d93f642f64180aa3';
const LIBRARIES = [
  `src/generated/FrozenNotesRefundVerifier.sol:RelationsLib:${LIB}`,
  `src/generated/FrozenDepositRefundVerifier.sol:RelationsLib:${LIB}`,
  `src/generated/UnprocessedDepositRefundVerifier.sol:RelationsLib:${LIB}`,
];

describe('linkedLibraries', () => {
  it('reads the path:Name:address entries of a forge broadcast record', () => {
    expect(linkedLibraries({ transactions: [], libraries: [LIBRARIES[0]] })).toEqual([LIBRARIES[0]]);
  });

  it('drops malformed entries and tolerates a record without libraries', () => {
    expect(linkedLibraries({ libraries: ['src/A.sol:Lib', 42, 'src/A.sol:Lib:0x12'] })).toEqual([]);
    expect(linkedLibraries({ transactions: [] })).toEqual([]);
    expect(linkedLibraries(null)).toEqual([]);
  });
});

describe('verifyTargets', () => {
  const manifest = {
    portal: '0xportal',
    frozenNotes: '0xfn',
    frozenDeposit: '0xfd',
    unprocessedDeposit: '0xud',
  };

  it('verifies plain contracts with guessed constructor args', () => {
    const portal = verifyTargets('1', manifest, LIBRARIES).find(t => t.field === 'portal');
    expect(portal).toEqual({
      field: 'portal',
      address: '0xportal',
      contract: 'src/core/OxidePortal.sol:OxidePortal',
      flags: ['--guess-constructor-args'],
    });
  });

  it('verifies each refund verifier with its own linked library and no constructor args', () => {
    const frozenNotes = verifyTargets('1', manifest, LIBRARIES).find(t => t.field === 'frozenNotes');
    expect(frozenNotes).toEqual({
      field: 'frozenNotes',
      address: '0xfn',
      contract: 'src/generated/FrozenNotesRefundVerifier.sol:HonkVerifier',
      flags: ['--libraries', LIBRARIES[0]],
    });
  });

  it('skips a refund verifier whose library is not recorded and names the flag', () => {
    const targets = verifyTargets('1', manifest, [LIBRARIES[0]]);
    expect(targets.find(t => t.field === 'frozenNotes')?.skip).toBeUndefined();
    expect(targets.find(t => t.field === 'frozenDeposit')?.skip).toMatch(
      /--libraries src\/generated\/FrozenDepositRefundVerifier.sol:RelationsLib:<address>/,
    );
  });

  it('omits contracts the manifest does not carry and picks the funder by chain', () => {
    const mainnet = verifyTargets('1', { fpcFunder: '0xf' }, []);
    const sepolia = verifyTargets('11155111', { fpcFunder: '0xf' }, []);
    expect(mainnet.map(t => t.contract)).toEqual(['src/periphery/fpc_funder/FPCFunderDAI.sol:FPCFunderDAI']);
    expect(sepolia.map(t => t.contract)).toEqual(['test/mocks/FPCFunderTestnet.sol:FPCFunderTestnet']);
  });

  it('verifies the version-scoped intent implementations', () => {
    const targets = verifyTargets('1', { depositSIPAImplementation: '0xd', registrationSIPAImplementation: '0xr' }, []);
    expect(targets).toEqual([
      {
        field: 'depositSIPAImplementation',
        address: '0xd',
        contract: 'src/periphery/DepositSIPA.sol:DepositSIPA',
        flags: ['--guess-constructor-args'],
      },
      {
        field: 'registrationSIPAImplementation',
        address: '0xr',
        contract: 'src/periphery/RegistrationSIPA.sol:RegistrationSIPA',
        flags: ['--guess-constructor-args'],
      },
    ]);
  });
});

describe('assertImplementationsBlessed', () => {
  const FACTORY = `0x${'11'.repeat(20)}` as const;
  const PORTAL = `0x${'22'.repeat(20)}` as const;
  const DEPOSIT = `0x${'44'.repeat(20)}` as const;
  const REGISTRATION = `0x${'55'.repeat(20)}` as const;
  const UPDATE = `0x${'88'.repeat(20)}` as const;
  const NAME_REGISTRY = `0x${'66'.repeat(20)}` as const;
  const CONTROLLER = `0x${'77'.repeat(20)}` as const;
  const expected = {
    sipaFactory: FACTORY,
    portal: PORTAL,
    depositSIPAImplementation: DEPOSIT,
    registrationSIPAImplementation: REGISTRATION,
    updateMetadataSIPAImplementation: UPDATE,
    nameRegistry: NAME_REGISTRY,
  };

  /** A chain where every read answers as a correct deploy would; `overrides` breaks one answer at a time. A
   *  mapping read is keyed by its first argument, a plain getter by the contract it is asked of. */
  function client(overrides: Record<string, unknown> = {}): any {
    const answers: Record<string, unknown> = {
      [`intentOf:${DEPOSIT}`]: 1,
      [`intentOf:${REGISTRATION}`]: 2,
      [`intentOf:${UPDATE}`]: 3,
      [`implementationFor:${PORTAL}:${SipaIntent.Deposit}`]: DEPOSIT,
      [`implementationFor:${PORTAL}:${SipaIntent.Registration}`]: REGISTRATION,
      [`implementationFor:${PORTAL}:${SipaIntent.UpdateMetadata}`]: UPDATE,
      [`PORTAL:${DEPOSIT}`]: PORTAL,
      [`PORTAL:${REGISTRATION}`]: PORTAL,
      [`PORTAL:${UPDATE}`]: PORTAL,
      [`NAME_REGISTRY:${UPDATE}`]: NAME_REGISTRY,
      [`DEPOSIT_FEE:${UPDATE}`]: METADATA_UPDATE_SWEEP_FEE,
      [`SIPA_FACTORY:${CONTROLLER}`]: FACTORY,
      [`DEPOSIT_FEE:${DEPOSIT}`]: DEPOSIT_SWEEP_FEE,
      [`DEPOSIT_FEE:${REGISTRATION}`]: REGISTRATION_SWEEP_FEE,
      [`registrationController:${NAME_REGISTRY}`]: CONTROLLER,
      [`REGISTRATION_FEE:${CONTROLLER}`]: 5_000_000_000_000_000_000n,
      [`REGISTRATION_MIN:${CONTROLLER}`]: 9_500_000_000_000_000_000n,
      ...overrides,
    };
    return {
      readContract: ({ address, functionName, args }: any) =>
        Promise.resolve(answers[`${functionName}:${args?.length ? args.join(':') : address}`]),
    };
  }

  it('verifies the update implementation and its controller factory', async () => {
    await expect(assertImplementationsBlessed(client(), expected)).resolves.toBeUndefined();
    await expect(
      assertImplementationsBlessed(client({ [`SIPA_FACTORY:${CONTROLLER}`]: NAME_REGISTRY }), {
        ...expected,
        updateMetadataSIPAImplementation: UPDATE,
      }),
    ).rejects.toThrow('metadata controller factory');
  });

  it('passes when both implementations are blessed against this portal', async () => {
    await expect(assertImplementationsBlessed(client(), expected)).resolves.toBeUndefined();
  });

  it('fails when an implementation was never blessed', async () => {
    await expect(assertImplementationsBlessed(client({ [`intentOf:${DEPOSIT}`]: 0 }), expected)).rejects.toThrow(
      /records .* as intent None, expected Deposit/,
    );
  });

  it('fails when an implementation carries another portal', async () => {
    const other = `0x${'99'.repeat(20)}`;
    await expect(assertImplementationsBlessed(client({ [`PORTAL:${DEPOSIT}`]: other }), expected)).rejects.toThrow(
      /portal/,
    );
  });

  it('fails when the portal is not pointed at the pair the deploy produced', async () => {
    const other = `0x${'99'.repeat(20)}`;
    await expect(
      assertImplementationsBlessed(
        client({ [`implementationFor:${PORTAL}:${SipaIntent.Registration}`]: other }),
        expected,
      ),
    ).rejects.toThrow(new RegExp(`registration implementation for portal ${PORTAL}`));
  });

  // The relayer's cut comes out of the registration fee, so a schedule under it reverts every registration. The
  // two are set in different places and nothing on chain relates them, which is why the deploy compares them.
  it('fails when the registration fee cannot cover the implementation relayer cut', async () => {
    await expect(
      assertImplementationsBlessed(
        client({ [`REGISTRATION_FEE:${CONTROLLER}`]: REGISTRATION_SWEEP_FEE - 1n }),
        expected,
      ),
    ).rejects.toThrow(/every registration on this schedule would revert/);
  });

  it('passes when the registration fee exactly covers the relayer cut, leaving the funder nothing', async () => {
    await expect(
      assertImplementationsBlessed(client({ [`REGISTRATION_FEE:${CONTROLLER}`]: REGISTRATION_SWEEP_FEE }), expected),
    ).resolves.toBeUndefined();
  });

  // A stablecoin funding is swapped into DAI before the floor check and may lose up to the swap's max slippage. The
  // quote has to clear the floor after that loss, or a payer who sends exactly the quoted figure in USDC is refused.
  it('fails when the quote no longer clears the floor after the stablecoin swap', async () => {
    await expect(
      assertImplementationsBlessed(
        client({ [`REGISTRATION_MIN:${CONTROLLER}`]: 10_000_000_000_000_000_000n }),
        expected,
      ),
    ).rejects.toThrow(/would be refused/);
  });

  it('passes when the quote clears the floor by exactly the swap max slippage', async () => {
    await expect(
      assertImplementationsBlessed(
        client({ [`REGISTRATION_MIN:${CONTROLLER}`]: 14_850_000_000_000_000_000n - 5_000_000_000_000_000_000n }),
        expected,
      ),
    ).resolves.toBeUndefined();
  });

  it('refuses a registry that blesses no controller', async () => {
    await expect(
      assertImplementationsBlessed(
        client({ [`registrationController:${NAME_REGISTRY}`]: `0x${'00'.repeat(20)}` }),
        expected,
      ),
    ).rejects.toThrow(/blesses no registration controller/);
  });
});

/** A complete record: every address an `01-l1` run writes, including the metadata implementation. */
const RECORD: RecordedTuple = {
  portal: `0x${'22'.repeat(20)}`,
  depositSubsidy: `0x${'33'.repeat(20)}`,
  plainWithdrawalExecutor: `0x${'99'.repeat(20)}`,
  operationExecutor: `0x${'aa'.repeat(20)}`,
  firstProverProofSubmitter: `0x${'bb'.repeat(20)}`,
  fpcFunder: `0x${'cc'.repeat(20)}`,
  depositSIPAImplementation: `0x${'44'.repeat(20)}`,
  registrationSIPAImplementation: `0x${'55'.repeat(20)}`,
  updateMetadataSIPAImplementation: `0x${'88'.repeat(20)}`,
  verifiers: {
    frozenNotes: `0x${'dd'.repeat(20)}`,
    frozenDeposit: `0x${'ee'.repeat(20)}`,
    unprocessedDeposit: `0x${'ff'.repeat(20)}`,
  },
};

describe('readRecordedTuple', () => {
  /** A version state whose reads answer from `record`; an absent key reads as undefined, like an unwritten address. */
  function state(record: Partial<RecordedTuple>): VersionState {
    const read =
      <K extends keyof RecordedTuple>(key: K) =>
      () =>
        Promise.resolve(record[key]);
    return {
      version: 'v9',
      getPortal: read('portal'),
      getDepositSubsidy: read('depositSubsidy'),
      getWithdrawalSubsidy: read('withdrawalSubsidy'),
      getProverSubsidy: read('proverSubsidy'),
      getPlainWithdrawalExecutor: read('plainWithdrawalExecutor'),
      getOperationExecutor: read('operationExecutor'),
      getFirstProverProofSubmitter: read('firstProverProofSubmitter'),
      getFpcFunder: read('fpcFunder'),
      getDepositSIPAImplementation: read('depositSIPAImplementation'),
      getRegistrationSIPAImplementation: read('registrationSIPAImplementation'),
      getUpdateMetadataSIPAImplementation: read('updateMetadataSIPAImplementation'),
      getVerifiers: read('verifiers'),
    } as unknown as VersionState;
  }

  /** The complete record without the named addresses. */
  function without(...keys: Array<keyof RecordedTuple>): Partial<RecordedTuple> {
    const record: Partial<RecordedTuple> = { ...RECORD };
    for (const key of keys) {
      delete record[key];
    }
    return record;
  }

  it('reads nothing while no portal is recorded', async () => {
    await expect(readRecordedTuple(state({}))).resolves.toBeUndefined();
  });

  it('refuses a partial record and names the missing addresses', async () => {
    await expect(readRecordedTuple(state(without('fpcFunder', 'verifiers')))).rejects.toThrow(
      /'v9' records portal 0x22[0-9a-f]+ but no fpcFunder, verifiers\. The record is partial[\s\S]*--force/,
    );
  });

  it('refuses a version recorded before the metadata implementation and names the remedy', async () => {
    await expect(readRecordedTuple(state(without('updateMetadataSIPAImplementation')))).rejects.toThrow(
      /'v9' was recorded before the metadata implementation[\s\S]*recorded commit[\s\S]*new version label/,
    );
  });

  it('returns the complete record with its metadata implementation', async () => {
    await expect(readRecordedTuple(state(RECORD))).resolves.toEqual(RECORD);
  });
});

describe('recordedBlessing', () => {
  const factory = `0x${'66'.repeat(20)}` as const;
  const registry = `0x${'77'.repeat(20)}` as const;

  it('carries every recorded implementation into the blessing check', () => {
    expect(recordedBlessing(RECORD, factory, registry)).toEqual({
      sipaFactory: factory,
      portal: RECORD.portal,
      depositSIPAImplementation: RECORD.depositSIPAImplementation,
      registrationSIPAImplementation: RECORD.registrationSIPAImplementation,
      updateMetadataSIPAImplementation: RECORD.updateMetadataSIPAImplementation,
      nameRegistry: registry,
    });
  });
});
