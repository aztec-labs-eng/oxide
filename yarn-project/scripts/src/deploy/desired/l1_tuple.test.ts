import { ForwardingTableAbi } from '@oxide/l1-contracts/artifacts.js';

import { describe, expect, it } from '@jest/globals';
import {
  ContractFunctionRevertedError,
  type Hex,
  type PublicClient,
  concatHex,
  keccak256,
  zeroAddress,
  zeroHash,
} from 'viem';

import {
  CREATE2_DEPLOYER,
  FORWARDING_TABLE_INTENTS,
  TUPLE_NODES,
  type TupleInputs,
  forwardingTableRowState,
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
  teeRegistry: A(0x7e9),
  priceFeed: A(0x694a),
  registry: A(0xa0bf),
  rollup: A(0x1234),
  rollupVersion: 1821665230n,
  nameRegistry: A(0x7777),
  sipaFactory: A(0x8888),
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
      'forwardingTable',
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

describe('the forwarding table row binding', () => {
  const a = predictTuple(INPUTS).addresses;
  const OTHER = A(0xbad);

  function client(row: { portal: string; intents: typeof FORWARDING_TABLE_INTENTS }, tableOwner = INPUTS.owner) {
    return {
      getCode: () => Promise.resolve('0x01'),
      readContract: ({ address, functionName, args }: { address: string; functionName: string; args: unknown[] }) => {
        if (functionName === '$rows') {
          return Promise.resolve(row.portal);
        }
        if (functionName === 'rowFor') {
          const entry = row.intents.find(e => e.intent === args[1]);
          return entry
            ? Promise.resolve([row.portal, OTHER, entry.beneficiaryFee, entry.sweepTip])
            : Promise.reject(new ContractFunctionRevertedError({ abi: ForwardingTableAbi, functionName }));
        }
        if (functionName === 'owner') {
          return Promise.resolve(address === a.forwardingTable ? tableOwner : INPUTS.owner);
        }
        return Promise.resolve(
          {
            implementationFor: zeroAddress,
            $depositConfig: [0n, 0n, 0n, 0n, 0n],
            $flowPricing: [0n, 0n],
            $subsidyPerProverClaim: 0n,
          }[functionName],
        );
      },
    } as unknown as PublicClient;
  }

  const setRow = async (c: PublicClient) =>
    (await readBindings(c, INPUTS, a)).find(binding => binding.name === 'forwardingTable.setRow')!;

  it('is done when the row names the portal and every intent of the label token', async () => {
    const status = await setRow(client({ portal: a.portal, intents: FORWARDING_TABLE_INTENTS }));
    expect(status.done).toBe(true);
    expect(status.blocked).toBeUndefined();
  });

  it('is not done when the table has no row for the token', async () => {
    const status = await setRow(client({ portal: zeroAddress, intents: [] }));
    expect(status.done).toBe(false);
    expect(status.observed).toEqual(forwardingTableRowState(zeroAddress, []));
  });

  it('is not done when an intent is missing or has other amounts', async () => {
    const [deposit, registration] = FORWARDING_TABLE_INTENTS;
    const status = await setRow(
      client({ portal: a.portal, intents: [deposit, { ...registration, sweepTip: registration.sweepTip + 1n }] }),
    );
    expect(status.done).toBe(false);
    expect(status.observed).toEqual([
      `portal=${a.portal.toLowerCase()}`,
      `Deposit=0/${deposit.sweepTip}`,
      `Registration=0/${registration.sweepTip + 1n}`,
      'UpdateMetadata=none',
    ]);
  });

  it('is blocked when another owner holds the table', async () => {
    const status = await setRow(client({ portal: zeroAddress, intents: [] }, OTHER));
    expect(status.blocked).toBe(
      `forwardingTable is owned by ${OTHER}; the configured signer cannot change its settings.`,
    );
  });

  it('writes the row before it hands the table to the post-deploy owner', () => {
    const calls = tupleBindingCalls({ ...INPUTS, postDeployOwner: OTHER }, a);
    const transfer = calls.find(call => call.name === `forwardingTable.owner = ${OTHER}`)!;
    expect(transfer.after).toEqual(['forwardingTable.setRow']);
    expect(calls.find(call => call.name === 'forwardingTable.setRow')!.args).toEqual([
      INPUTS.token,
      a.portal,
      FORWARDING_TABLE_INTENTS,
    ]);
  });
});
