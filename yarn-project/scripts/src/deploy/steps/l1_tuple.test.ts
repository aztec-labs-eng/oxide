import { SIPAFactoryAbi, SipaIntent } from '@oxide/l1-contracts';

import { describe, expect, it, jest } from '@jest/globals';
import {
  type Address,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  type Hex,
  type PublicClient,
  type WalletClient,
  concatHex,
  encodeErrorResult,
  keccak256,
  parseAbi,
} from 'viem';

import {
  type BindingStatus,
  CREATE2_DEPLOYER,
  CREATE2_DEPLOYER_CODE_HASH,
  TUPLE_DEFAULTS,
  TUPLE_NODES,
  type TupleAddresses,
  type TupleInputs,
  applyTuple,
  predictTuple,
  readBindings,
  tupleBindingCalls,
  tupleSalt,
} from './l1_tuple.js';

const A = (n: number): `0x${string}` => `0x${n.toString(16).padStart(40, '0')}`;
const INPUTS: TupleInputs = {
  deploymentEnv: 'staging',
  version: 'v9',
  chainId: '11155111',
  owner: A(0xf39f),
  token: A(0x6b9e),
  certManager: A(0x5a6b),
  nitroValidator: A(0x3edb),
  priceFeed: A(0x694a),
  registry: A(0xa0bf),
  rollup: A(0x1234),
  rollupVersion: 1821665230n,
  nameRegistry: A(0x7777),
  sipaFactory: A(0x8888),
  fpcBeneficiary: `0x${'ab'.repeat(32)}`,
  fpcFundingCut: 10n ** 17n,
  rate: TUPLE_DEFAULTS.rate,
  globalLimit: TUPLE_DEFAULTS.globalLimit,
  depositConfig: TUPLE_DEFAULTS.depositConfig,
  pricing: {
    withdrawalSubsidyStartPriceWei: 1n,
    refundSubsidyStartPriceWei: 2n,
    maxSubsidyPerWithdrawal: 3n,
    maxSubsidyPerRefund: 4n,
    subsidyPerProverClaim: 5n,
  },
};

describe('predictTuple', () => {
  it('is a pure function of its inputs and names every node', () => {
    const a = predictTuple(INPUTS);
    const b = predictTuple({ ...INPUTS });
    expect(a.addresses).toEqual(b.addresses);
    expect(Object.keys(a.addresses).sort()).toEqual([...TUPLE_NODES].sort());
    expect(new Set(Object.values(a.addresses)).size).toBe(TUPLE_NODES.length);
    expect(
      tupleBindingCalls(INPUTS, a.addresses)
        .filter(call => call.functionName === 'bless')
        .map(call => call.args),
    ).toEqual([
      [a.addresses.depositSIPAImplementation],
      [a.addresses.registrationSIPAImplementation],
      [a.addresses.updateMetadataSIPAImplementation],
    ]);
  });

  it('follows the CREATE2 formula of the deterministic deployer', () => {
    const p = predictTuple(INPUTS);
    const salt = tupleSalt(INPUTS, 'operationExecutor');
    const manual = `0x${keccak256(concatHex(['0xff', CREATE2_DEPLOYER, salt, keccak256(p.initcodes.operationExecutor)])).slice(26)}`;
    expect(p.addresses.operationExecutor.toLowerCase()).toBe(manual);
  });

  it('keeps the env-scoped nodes across versions and moves the generation nodes', () => {
    const v9 = predictTuple(INPUTS).addresses;
    const v10 = predictTuple({ ...INPUTS, version: 'v10' }).addresses;
    for (const node of [
      'frozenNotes',
      'frozenDeposit',
      'unprocessedDeposit',
      'operationExecutor',
      'fpcFunder',
    ] as const) {
      expect(v10[node]).toBe(v9[node]);
    }
    for (const node of [
      'portal',
      'depositSubsidy',
      'withdrawalSubsidy',
      'proverSubsidy',
      'depositSIPAImplementation',
      'registrationSIPAImplementation',
      'updateMetadataSIPAImplementation',
    ] as const) {
      expect(v10[node]).not.toBe(v9[node]);
    }
  });

  it('moves every dependent address when an input or the env changes', () => {
    const base = predictTuple(INPUTS).addresses;
    expect(predictTuple({ ...INPUTS, deploymentEnv: 'prod' }).addresses.operationExecutor).not.toBe(
      base.operationExecutor,
    );
    const otherFeed = predictTuple({ ...INPUTS, priceFeed: A(0x9999) }).addresses;
    expect(otherFeed.fpcFunder).toBe(base.fpcFunder);
    expect(otherFeed.depositSubsidy).not.toBe(base.depositSubsidy);
    expect(otherFeed.portal).toBe(base.portal);
    const otherToken = predictTuple({ ...INPUTS, token: A(0x1111) }).addresses;
    expect(otherToken.fpcFunder).not.toBe(base.fpcFunder);
    expect(otherToken.portal).not.toBe(base.portal);
  });

  it('links each verifier against its own relations library', () => {
    const p = predictTuple(INPUTS);
    for (const [verifier, lib] of [
      ['frozenNotes', 'frozenNotesRelationsLib'],
      ['frozenDeposit', 'frozenDepositRelationsLib'],
      ['unprocessedDeposit', 'unprocessedDepositRelationsLib'],
    ] as const) {
      const code: Hex = p.initcodes[verifier];
      expect(code.toLowerCase()).toContain(p.addresses[lib].slice(2).toLowerCase());
      expect(code).not.toContain('__$');
    }
  });
});

/** The runtime code of the deterministic deployment proxy, the same on every chain the tuple deploys to. */
const CREATE2_DEPLOYER_CODE: Hex =
  '0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3';

/**
 * The revert viem raises for a factory call the node refuses with "execution reverted" and the given revert data.
 * A factory compiled before the metadata intent refuses intent 3 in its ABI decoder with no data; a node reports
 * that as no `data` field (Sepolia) or as `0x` (anvil).
 */
function factoryRevert(args: readonly unknown[], data?: Hex, message = 'execution reverted'): Error {
  const revert = new ContractFunctionRevertedError({
    abi: SIPAFactoryAbi,
    functionName: 'implementationFor',
    data,
    message,
  });
  return new ContractFunctionExecutionError(revert, {
    abi: SIPAFactoryAbi,
    functionName: 'implementationFor',
    args: [...args],
  });
}

/**
 * A chain that holds the deterministic deployer and a SIPA factory owned by the tuple owner, and nothing of the tuple
 * except an optional Portal. The factory answers the deposit and registration lookups with zero and fails the
 * metadata lookup with `intentThree`, by default the empty revert of a two-intent factory.
 */
function chainWithFactory(
  a: TupleAddresses,
  options: { portalDeployed: boolean; intentThree?: (args: readonly unknown[]) => Error },
) {
  const coded = new Set([INPUTS.sipaFactory, ...(options.portalDeployed ? [a.portal] : [])].map(x => x.toLowerCase()));
  const readContract = jest.fn(({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
    switch (functionName) {
      case 'owner':
        return Promise.resolve(INPUTS.owner);
      case 'implementationFor':
        expect(args?.[0]).toBe(a.portal);
        return args?.[1] === SipaIntent.UpdateMetadata
          ? Promise.reject((options.intentThree ?? factoryRevert)(args ?? []))
          : Promise.resolve(A(0));
      default:
        throw new Error(`Unexpected read: ${functionName}`);
    }
  });
  const publicClient = {
    getCode: ({ address }: { address: Address }) =>
      Promise.resolve(
        address.toLowerCase() === CREATE2_DEPLOYER.toLowerCase()
          ? CREATE2_DEPLOYER_CODE
          : coded.has(address.toLowerCase())
            ? '0x01'
            : '0x',
      ),
    readContract,
  } as unknown as PublicClient;
  return { publicClient, readContract };
}

describe('readBindings on a two-intent SIPA factory', () => {
  const a = predictTuple(INPUTS).addresses;
  const blessing = (statuses: BindingStatus[], impl: string): BindingStatus =>
    statuses.find(s => s.name === `bless ${impl}`)!;

  it.each([undefined, '0x'] as const)(
    'blocks the metadata blessing before the Portal exists and leaves the other blessings to do (data %s)',
    async data => {
      const { publicClient } = chainWithFactory(a, {
        portalDeployed: false,
        intentThree: args => factoryRevert(args, data),
      });
      const statuses = await readBindings(publicClient, INPUTS, a);
      expect(blessing(statuses, 'updateMetadataSIPAImplementation').blocked).toMatch(/decodes two intents/);
      expect(blessing(statuses, 'depositSIPAImplementation').blocked).toBeUndefined();
      expect(blessing(statuses, 'registrationSIPAImplementation').blocked).toBeUndefined();
    },
  );

  it('reads the other blessings of a deployed Portal and blocks the metadata one instead of failing', async () => {
    const { publicClient, readContract } = chainWithFactory(a, { portalDeployed: true });
    const statuses = await readBindings(publicClient, INPUTS, a);
    expect(blessing(statuses, 'updateMetadataSIPAImplementation').blocked).toMatch(/decodes two intents/);
    expect(blessing(statuses, 'depositSIPAImplementation')).toMatchObject({ done: false, observed: A(0) });
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: 'implementationFor', args: [a.portal, SipaIntent.Deposit] }),
    );
  });

  it('refuses the apply before any transaction', async () => {
    expect(keccak256(CREATE2_DEPLOYER_CODE)).toBe(CREATE2_DEPLOYER_CODE_HASH);
    const { publicClient } = chainWithFactory(a, { portalDeployed: false });
    const sendTransaction = jest.fn(() => Promise.reject(new Error('a deployment reached the chain')));
    const writeContract = jest.fn(() => Promise.reject(new Error('a binding reached the chain')));
    const walletClient = { sendTransaction, writeContract } as unknown as WalletClient;
    await expect(
      applyTuple({ publicClient, walletClient, account: INPUTS.owner }, INPUTS, {}, () => {}),
    ).rejects.toThrow(/decodes two intents[\s\S]*Nothing was deployed/);
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(writeContract).not.toHaveBeenCalled();
  });

  it.each([
    ['a transport failure', () => new Error('rpc down'), /rpc down/],
    [
      'an internal node error',
      (args: readonly unknown[]) => factoryRevert(args, undefined, 'header not found'),
      /header not found/,
    ],
    [
      'a revert with data',
      (args: readonly unknown[]) =>
        factoryRevert(
          args,
          encodeErrorResult({ abi: parseAbi(['error Error(string)']), errorName: 'Error', args: ['paused'] }),
        ),
      /paused/,
    ],
  ])('propagates %s from the metadata lookup', async (_, intentThree, expected) => {
    const { publicClient } = chainWithFactory(a, { portalDeployed: true, intentThree });
    await expect(readBindings(publicClient, INPUTS, a)).rejects.toThrow(expected);
  });
});
