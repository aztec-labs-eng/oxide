import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import type { Contract, ContractFunctionInteraction } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';

import { OxideTokenContractArtifact } from '@oxide/noir-contracts.js/OxideToken';
import { getUserPayloadHash } from '@oxide/oxide-lib/content_hash.js';
import type { WithdrawalFinalizationData } from '@oxide/oxide-lib/withdrawal_finalization_data.js';

import { describe, expect, it, jest } from '@jest/globals';

import {
  type TransferOperation,
  type WithdrawBatchOperation,
  type WithdrawOperation,
  buildFinalizationRequestCalls,
  buildOperationCall,
  getMaxBatchWithdrawals,
  withdrawalsOfOperation,
} from './l2_operations.js';
import { buildSimulationFinalizationData } from './submitted_withdrawal.js';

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
  const withdrawBatch = jest.fn();
  const contract = {
    artifact: OxideTokenContractArtifact,
    // eslint-disable-next-line camelcase
    methods: { withdraw_batch: withdrawBatch },
  } as unknown as Contract;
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

describe('buildFinalizationRequestCalls', () => {
  /** A stand-in for the call that broadcasts `data`. */
  const callFor = (data: WithdrawalFinalizationData[]) =>
    data.map(d => d.amount) as unknown as ContractFunctionInteraction;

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
    const operations = [
      { ...first, buildFinalizationRequestCalls: (data: WithdrawalFinalizationData[]) => data.map(d => callFor([d])) },
      transfer,
      single,
      { ...second, buildFinalizationRequestCalls: (data: WithdrawalFinalizationData[]) => [callFor(data)] },
    ];

    const finalizationData = operations.flatMap(withdrawalsOfOperation).map(buildSimulationFinalizationData);

    expect(buildFinalizationRequestCalls(operations, finalizationData)).toEqual([[1n], [2n], [3n], [4n, 5n, 6n]]);
  });
});
