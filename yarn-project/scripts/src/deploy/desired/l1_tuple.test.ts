import { describe, expect, it } from '@jest/globals';
import { type Hex, type PublicClient, concatHex, keccak256, zeroHash } from 'viem';

import { CREATE2_DEPLOYER, TUPLE_NODES, type TupleInputs, predictTuple, readBindings, tupleSalt } from './l1_tuple.js';

const A = (n: number): `0x${string}` => `0x${n.toString(16).padStart(40, '0')}`;
const INPUTS: TupleInputs = {
  deploymentEnv: 'staging',
  version: 'v9',
  chainId: '11155111',
  owner: A(0xf39f),
  token: A(0x6b9e),
  teeRegistry: A(0x7e9),
  priceFeed: A(0x694a),
  registry: A(0xa0bf),
  rollup: A(0x1234),
  rollupVersion: 1821665230n,
  nameRegistry: A(0x7777),
  sipaFactory: A(0x8888),
  forwardingTable: A(0x9999),
  depositTip: 25n * 10n ** 16n,
  depositFee: 0n,
  fpcBeneficiary: `0x${'ab'.repeat(32)}`,
  txAmountCap: 2583n * 10n ** 18n,
  rate: (50_000n * 10n ** 18n) / 86_400n,
  globalLimit: 50_000n * 10n ** 18n,
  depositConfig: {
    approximateMinProfit: 10n ** 17n,
    max: 12n * 10n ** 18n,
    minFee: 25n * 10n ** 16n,
    minCreditedAmount: 0n,
    overheadGas: 0n,
  },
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
  });

  it('follows the CREATE2 formula of the deterministic deployer', () => {
    const p = predictTuple(INPUTS);
    const salt = tupleSalt(INPUTS, 'operationExecutor');
    const manual = `0x${keccak256(concatHex(['0xff', CREATE2_DEPLOYER, salt, keccak256(p.initcodes.operationExecutor)])).slice(26)}`;
    expect(p.addresses.operationExecutor.toLowerCase()).toBe(manual);
  });

  it('puts the portal at the CREATE2 address of the factory', () => {
    const p = predictTuple(INPUTS);
    const manual = `0x${keccak256(concatHex(['0xff', p.addresses.portalFactory, zeroHash, keccak256(p.initcodes.portal)])).slice(26)}`;
    expect(p.addresses.portal.toLowerCase()).toBe(manual);
  });

  it('leaves the factory out for an existing portal', () => {
    expect(predictTuple(INPUTS, { portal: A(0x5555) }).addresses.portalFactory).toBeUndefined();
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
      'depositSIPAImplementation',
      'updateMetadataSIPAImplementation',
    ] as const) {
      expect(v10[node]).toBe(v9[node]);
    }
    for (const node of [
      'portal',
      'depositSubsidy',
      'withdrawalSubsidy',
      'proverSubsidy',
      'registrationSIPAImplementation',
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

describe('forwarding-table beneficiary binding', () => {
  it('detects a deployer beneficiary even when the row is already correct', async () => {
    const predicted = predictTuple(INPUTS).addresses;
    let beneficiary = INPUTS.owner;
    const client = {
      getCode: ({ address }: { address: string }) =>
        Promise.resolve([INPUTS.forwardingTable, predicted.portal].includes(address as `0x${string}`) ? '0x01' : '0x'),
      readContract: ({ functionName }: { functionName: string }) => {
        if (functionName === '$beneficiary') {
          return Promise.resolve(beneficiary);
        }
        if (functionName === 'owner') {
          return Promise.resolve(INPUTS.owner);
        }
        if (functionName === 'rowFor') {
          return Promise.resolve([predicted.portal, INPUTS.depositTip, INPUTS.depositFee, beneficiary]);
        }
        throw new Error(`Unexpected read ${functionName}`);
      },
    } as unknown as PublicClient;
    const before = await readBindings(client, INPUTS, predicted);
    expect(before.find(binding => binding.name === 'forwardingTable.setRow')?.done).toBe(true);
    expect(before.find(binding => binding.name === 'forwardingTable.setBeneficiary')).toMatchObject({
      done: false,
      observed: INPUTS.owner,
    });
    beneficiary = predicted.fpcFunder;
    const after = await readBindings(client, INPUTS, predicted);
    expect(after.find(binding => binding.name === 'forwardingTable.setBeneficiary')).toMatchObject({
      done: true,
      observed: predicted.fpcFunder.toLowerCase(),
    });
  });
});
