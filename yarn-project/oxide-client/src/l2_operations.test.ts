import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';

import { OxideTokenContractArtifact } from '@oxide/noir-contracts.js/OxideToken';
import { getUserPayloadHash } from '@oxide/oxide-lib/content_hash.js';
import type { WithdrawalFinalizationData } from '@oxide/oxide-lib/withdrawal_finalization_data.js';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import {
  type Operation,
  type TokenOperationHandle,
  type TransferOperation,
  type WithdrawBatchOperation,
  type WithdrawOperation,
  buildFinalizationRequestCalls,
  buildOperationCall,
  getMaxBatchWithdrawals,
  snapshotOperation,
  withdrawalsOfOperation,
} from './l2_operations.js';
import { buildSimulationFinalizationData } from './submitted_withdrawal.js';

type Methods = TokenOperationHandle['methods'];
const withdrawBatch = jest.fn<Methods['withdraw_batch']>();
const contract: TokenOperationHandle = {
  artifact: OxideTokenContractArtifact,
  methods: {
    transfer: jest.fn<Methods['transfer']>(),
    withdraw: jest.fn<Methods['withdraw']>(),
    // eslint-disable-next-line camelcase
    withdraw_batch: withdrawBatch,
  },
};

beforeEach(() => {
  withdrawBatch.mockClear();
});

async function batch(amounts: bigint[]): Promise<WithdrawBatchOperation> {
  return {
    kind: 'withdrawBatch',
    from: await AztecAddress.random(),
    executor: EthAddress.random(),
    userPayload: Buffer.from('payload'),
    withdrawals: amounts.map((amount, i) => ({ amount, proverTip: BigInt(i), recoveryMemo: Buffer.from([i]) })),
  };
}

describe('buildOperationCall for a batch', () => {
  const max = getMaxBatchWithdrawals(OxideTokenContractArtifact);

  it('fills the unused slots with zeros', async () => {
    const op = await batch([30n, 20n]);
    const nonce = Fr.random();
    buildOperationCall(contract, op, nonce);

    const unused = Array<bigint>(max - 2).fill(0n);
    expect(withdrawBatch).toHaveBeenCalledWith(
      op.from,
      op.executor,
      getUserPayloadHash(op.userPayload),
      [30n, 20n, ...unused],
      [0n, 1n, ...unused],
      nonce,
    );
  });

  it('rejects a batch that the call cannot carry', async () => {
    const tooMany = await batch(Array(max + 1).fill(1n));
    expect(() => buildOperationCall(contract, tooMany, Fr.ZERO)).toThrow(`1 to ${max} withdrawals, got ${max + 1}`);
    const empty = await batch([]);
    expect(() => buildOperationCall(contract, empty, Fr.ZERO)).toThrow(`1 to ${max} withdrawals, got 0`);
  });
});

describe('withdrawalsOfOperation', () => {
  it('gives each withdrawal of a batch the owner, executor and payload of the batch, in order', async () => {
    const op = await batch([30n, 20n]);
    const { from, executor, userPayload } = op;
    const shared = { kind: 'withdraw', from, executor, userPayload };
    expect(withdrawalsOfOperation(op)).toEqual([
      { ...shared, amount: 30n, proverTip: 0n, recoveryMemo: Buffer.from([0]) },
      { ...shared, amount: 20n, proverTip: 1n, recoveryMemo: Buffer.from([1]) },
    ]);
  });
});

// The token reads a 0 amount as an unused slot and emits no withdrawal for it.
it.each([
  { name: 'trailing zero', amounts: [7n, 0n] },
  { name: 'interior zero', amounts: [7n, 0n, 5n] },
  { name: 'negative', amounts: [7n, -1n] },
])('a batch with a $name amount has no call and no declared withdrawals', async ({ amounts }) => {
  const op = await batch(amounts);
  const message = 'Withdrawal 1 of the batch must have a positive amount';
  expect(() => buildOperationCall(contract, op, Fr.ZERO)).toThrow(message);
  expect(withdrawBatch).not.toHaveBeenCalled();
  expect(() => withdrawalsOfOperation(op)).toThrow(message);
});

describe('snapshotOperation', () => {
  it('keeps the withdrawals, the payload and the memos of a batch that the caller changes later', async () => {
    const op = await batch([30n, 20n]);
    const { from, executor } = op;
    const copy = snapshotOperation(op);

    op.userPayload.fill(0);
    op.withdrawals[0].recoveryMemo!.fill(9);
    op.withdrawals[0].amount = 1n;
    op.withdrawals.pop();

    expect(copy).toEqual({
      kind: 'withdrawBatch',
      from,
      executor,
      userPayload: Buffer.from('payload'),
      withdrawals: [
        { amount: 30n, proverTip: 0n, recoveryMemo: Buffer.from([0]) },
        { amount: 20n, proverTip: 1n, recoveryMemo: Buffer.from([1]) },
      ],
    });
  });

  it('keeps the payload and the memo of a withdrawal, and the metadata of a transfer', async () => {
    const [withdrawal] = withdrawalsOfOperation(await batch([30n]));
    const meta = [new Fr(1n), new Fr(2n)];
    const { from } = withdrawal;
    const copies = [withdrawal, { kind: 'transfer', from, to: from, amount: 9n, meta } as const].map(snapshotOperation);

    withdrawal.userPayload.fill(0);
    withdrawal.recoveryMemo!.fill(9);
    meta.pop();

    expect(copies).toMatchObject([
      { userPayload: Buffer.from('payload'), recoveryMemo: Buffer.from([0]) },
      { meta: [new Fr(1n), new Fr(2n)] },
    ]);
  });
});

describe('buildFinalizationRequestCalls', () => {
  /** A stand-in for the call that broadcasts `data`. */
  const callFor = (data: WithdrawalFinalizationData[]) =>
    data.map(d => d.amount) as unknown as ContractFunctionInteraction;

  const finalizationDataOf = (operations: Operation[]) =>
    operations.flatMap(withdrawalsOfOperation).map(buildSimulationFinalizationData);

  it('gives each operation the finalization data of its own withdrawals', async () => {
    const [first, second] = [await batch([1n, 2n]), await batch([4n, 5n, 6n])];
    const { from, executor, userPayload } = first;
    const transfer: TransferOperation = { kind: 'transfer', from, to: from, amount: 9n };
    const single: WithdrawOperation = {
      kind: 'withdraw',
      from,
      executor,
      userPayload,
      amount: 3n,
      proverTip: 0n,
      buildFinalizationRequestCall: data => callFor([data]),
    };
    const operations: Operation[] = [
      { ...first, buildFinalizationRequestCalls: data => data.map(d => callFor([d])) },
      transfer,
      single,
      { ...second, buildFinalizationRequestCalls: data => [callFor(data)] },
    ];

    const calls = buildFinalizationRequestCalls(operations, finalizationDataOf(operations));

    expect(calls).toEqual([[1n], [2n], [3n], [4n, 5n, 6n]]);
  });

  it('rejects data that is not of the declared withdrawals, before it builds a call', async () => {
    const buildCalls = jest.fn<NonNullable<WithdrawBatchOperation['buildFinalizationRequestCalls']>>(() => []);
    const operations: Operation[] = [
      { ...(await batch([5n, 8n])), buildFinalizationRequestCalls: buildCalls },
      { ...(await batch([3n])), buildFinalizationRequestCalls: buildCalls },
    ];
    const [a, b, c] = finalizationDataOf(operations);
    const build = (data: WithdrawalFinalizationData[]) => () => buildFinalizationRequestCalls(operations, data);

    expect(build([a, b])).toThrow('3 withdrawal(s) got 2 finalization data entries');
    expect(build([a, b, c, c])).toThrow('3 withdrawal(s) got 4 finalization data entries');
    expect(build([b, a, c])).toThrow('Finalization data 0 does not match its withdrawal');
    expect(build([a, b, { ...c, executor: EthAddress.random() }])).toThrow('Finalization data 2 does not match');
    expect(build([a, b, { ...c, userPayload: Buffer.from('other') }])).toThrow('Finalization data 2 does not match');
    expect(build([a, b, { ...c, proverTip: c.proverTip + 1n }])).toThrow('Finalization data 2 does not match');
    expect(buildCalls).not.toHaveBeenCalled();
  });
});
