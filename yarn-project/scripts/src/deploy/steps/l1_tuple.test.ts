import { SipaIntent } from '@oxide/l1-contracts';

import { describe, expect, it, jest } from '@jest/globals';
import { type Hex, type PublicClient, type WalletClient, concatHex, keccak256 } from 'viem';

import {
  CREATE2_DEPLOYER,
  TUPLE_DEFAULTS,
  TUPLE_NODES,
  type TupleInputs,
  applyTupleBinding,
  flowPricing,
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

  it('keeps a recorded metadata implementation and its blessing', () => {
    const existing = { portal: A(100), updateMetadataSIPAImplementation: A(103) };
    const predicted = predictTuple(INPUTS, existing);
    expect(predicted.addresses.updateMetadataSIPAImplementation).toBe(existing.updateMetadataSIPAImplementation);
    expect(predicted.given).toContain('updateMetadataSIPAImplementation');
    expect(tupleBindingCalls(INPUTS, predicted.addresses)).toContainEqual(
      expect.objectContaining({
        name: 'bless updateMetadataSIPAImplementation',
        args: [existing.updateMetadataSIPAImplementation],
      }),
    );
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

describe('legacy factory reruns', () => {
  it('plans and reuses a recorded two-intent deployment without a metadata lookup or blessing', async () => {
    const existing = {
      portal: A(100),
      depositSIPAImplementation: A(101),
      registrationSIPAImplementation: A(102),
    };
    const predicted = predictTuple(INPUTS, existing);

    // A factory deployed before the metadata intent: its enum decoder rejects intent 3 with a revert.
    const readContract = jest.fn(({ functionName, args }: { functionName: string; args: unknown[] }) => {
      switch (functionName) {
        case 'owner':
          return Promise.resolve(INPUTS.owner);
        case 'implementationFor':
          expect(args[0]).toBe(existing.portal);
          if (args[1] === SipaIntent.Deposit) {
            return Promise.resolve(existing.depositSIPAImplementation);
          }
          if (args[1] === SipaIntent.Registration) {
            return Promise.resolve(existing.registrationSIPAImplementation);
          }
          return Promise.reject(new Error(`Legacy factory enum decoder rejects intent ${args[1]}`));
        case '$depositConfig': {
          const c = INPUTS.depositConfig;
          return Promise.resolve([c.approximateMinProfit, c.max, c.minFee]);
        }
        case '$flowPricing': {
          const p = flowPricing(INPUTS.pricing)[Number(args[0])][1];
          return Promise.resolve([p.startPriceWei, p.maxSubsidy]);
        }
        case '$subsidyPerProverClaim':
          return Promise.resolve(INPUTS.pricing.subsidyPerProverClaim);
        default:
          throw new Error(`Unexpected read: ${functionName}`);
      }
    });
    const publicClient = {
      getCode: jest.fn(({ address }: { address: string }) => {
        expect(address).toBeDefined();
        return Promise.resolve('0x01');
      }),
      readContract,
    } as unknown as PublicClient;

    const statuses = await readBindings(publicClient, INPUTS, predicted.addresses);
    expect(statuses.every(status => status.done)).toBe(true);
    expect(statuses.map(status => status.name)).not.toContain('bless updateMetadataSIPAImplementation');
    expect(predicted.addresses).not.toHaveProperty('updateMetadataSIPAImplementation');

    const calls = tupleBindingCalls(INPUTS, predicted.addresses);
    expect(calls.filter(call => call.functionName === 'bless').map(call => call.args)).toEqual([
      [existing.depositSIPAImplementation],
      [existing.registrationSIPAImplementation],
    ]);

    const writeContract = jest.fn();
    for (const call of calls) {
      await expect(
        applyTupleBinding(
          { publicClient, walletClient: { writeContract } as unknown as WalletClient, account: INPUTS.owner },
          INPUTS,
          predicted.addresses,
          call.name,
        ),
      ).resolves.toBe(false);
    }
    expect(writeContract).not.toHaveBeenCalled();
  });
});
