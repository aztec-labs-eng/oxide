import { type AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { MAX_L2_TO_L1_MSGS_PER_TX } from '@aztec-labs/constants';

import type { SubmitResult, WithdrawBatchOperation } from '@oxide/oxide-client/l2_operations.js';
import type { RecoveredWithdrawal } from '@oxide/oxide-client/withdrawal_recovery.js';
import { chunkRecoveryData } from '@oxide/oxide-lib/withdrawal_recovery_data.js';

import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';

import { Portal } from '../test_utils/portal/portal.js';
import { PortalFactory, TX_AMOUNT_CAP } from '../test_utils/portal/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';

const TIMEOUT = 1_200_000;

const BATCH_SIZE = MAX_L2_TO_L1_MSGS_PER_TX;

// The user payloads whose recovery data, without a memo, takes one chunk and two chunks.
const PAYLOAD_BYTES = { 1: 101, 2: 320 } as const;

// Bob sends each tx and does not own the funds, so each batch takes the delegated path.
describe('withdraw_batch', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let alice: AztecAddress;
  let bob: AztecAddress;
  let carol: AztecAddress;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({
      accounts: { amount: 3 },
      // Automine does not prove, so with the default one-epoch proof window the archiver prunes the chain mid-suite.
      setupOptions: { aztecProofSubmissionEpochs: 16 },
    });
    [alice, bob, carol] = rollupSetup.context.accounts;
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: TX_AMOUNT_CAP * 100n });
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  /** Gives `owner` one note of each amount. */
  async function giveNotes(owner: AztecAddress, amounts: bigint[]): Promise<void> {
    for (const amount of amounts) {
      await portal.depositAndStore(bob, amount);
      await portal.transfer(bob, owner, amount);
    }
  }

  /** `BATCH_SIZE` equal withdrawals. */
  function fullBatch(args: {
    from: AztecAddress;
    amount: bigint;
    payloadBytes: number;
    memoBytes?: number;
    executor?: EthAddress;
  }): WithdrawBatchOperation {
    const withdrawal = { amount: args.amount, proverTip: 0n, recoveryMemo: randomBytes(args.memoBytes ?? 0) };
    return {
      kind: 'withdrawBatch',
      from: args.from,
      executor: args.executor ?? EthAddress.random(),
      userPayload: randomBytes(args.payloadBytes),
      withdrawals: Array(BATCH_SIZE).fill(withdrawal),
    };
  }

  /** The number of recovery chunks of each withdrawal. */
  function chunkCounts(op: WithdrawBatchOperation, { withdrawals }: SubmitResult): number[] {
    return withdrawals.map(({ finalizationData }, i) => {
      const memo = op.withdrawals[i].recoveryMemo!;
      return chunkRecoveryData({ finalizationData, memo }).length;
    });
  }

  /** Expects that a fresh wallet with the owner's keys gives the withdrawals of `result`, in their order. */
  async function expectRecovered(op: WithdrawBatchOperation, result: SubmitResult): Promise<RecoveredWithdrawal[]> {
    const recovered = await portal.recoverWithdrawals(op.from, result.receipt.txHash);
    expect(recovered.map(w => w.withdrawalIndex)).toEqual(result.withdrawals.map(w => w.withdrawalIndex));
    expect(recovered.map(w => w.messageIndexInTx)).toEqual([...recovered.keys()]);
    expect(recovered.map(w => w.finalizationData)).toEqual(result.withdrawals.map(w => w.finalizationData));
    expect(recovered.map(w => w.finalizationData.amount)).toEqual(op.withdrawals.map(w => w.amount));
    expect(recovered.map(w => w.memo)).toEqual(op.withdrawals.map(w => w.recoveryMemo));
    return recovered;
  }

  it.each([1, 2] as const)(
    `withdraws ${BATCH_SIZE} times the cap, with %i recovery chunk(s) for each withdrawal`,
    async chunks => {
      await giveNotes(alice, Array(BATCH_SIZE).fill(TX_AMOUNT_CAP));
      const balanceBefore = await portal.getPrivateBalance(alice);
      const op = fullBatch({ from: alice, amount: TX_AMOUNT_CAP, payloadBytes: PAYLOAD_BYTES[chunks] });

      const result = await portal.prebuiltOps(op).submit(bob);

      expect(chunkCounts(op, result)).toEqual(Array(BATCH_SIZE).fill(chunks));
      expect(result.tokenOperation.spentNotes).toHaveLength(BATCH_SIZE);
      // Only the change note.
      expect(result.tokenOperation.createdNotes).toHaveLength(1);
      expect(await portal.getPrivateBalance(alice)).toBe(balanceBefore - TX_AMOUNT_CAP * BigInt(BATCH_SIZE));
      await expectRecovered(op, result);
    },
  );

  // The first call spends 2 notes and 2 deposits, which is all that it can spend, and a nested call spends the rest. The
  // 24 recovery chunks take two nested calls more.
  it('withdraws from notes and deposits that take the limit of the first call', async () => {
    await giveNotes(carol, [100n, 100n, 100n]);
    for (let i = 0; i < 3; i++) {
      await portal.depositAndStore(carol, 100n);
    }
    const op = fullBatch({ from: carol, amount: 75n, payloadBytes: PAYLOAD_BYTES[2], memoBytes: 200 });

    const result = await portal.prebuiltOps(op).submit(bob);

    expect(chunkCounts(op, result)).toEqual(Array(BATCH_SIZE).fill(3));
    expect(result.tokenOperation.spentNotes).toHaveLength(3);
    expect(result.tokenOperation.deposits).toHaveLength(3);
    expect(await portal.getPrivateBalance(carol)).toBe(0n);
    await expectRecovered(op, result);
  });

  it('a fresh wallet recovers a batch with uneven records that follows another withdrawal in the tx', async () => {
    await giveNotes(alice, [1_000n]);
    const single = {
      kind: 'withdraw' as const,
      from: alice,
      executor: EthAddress.random(),
      userPayload: randomBytes(16),
      amount: 7n,
      proverTip: 0n,
    };
    const memos = [randomBytes(700), Buffer.alloc(0), randomBytes(2_000), randomBytes(300)];
    const buildFinalizationRequestCalls = jest.fn(() => []);
    const batch: WithdrawBatchOperation = {
      kind: 'withdrawBatch',
      from: alice,
      executor: EthAddress.random(),
      userPayload: randomBytes(PAYLOAD_BYTES[1]),
      withdrawals: memos.map((recoveryMemo, i) => ({ amount: BigInt(10 + i), proverTip: BigInt(i), recoveryMemo })),
      buildFinalizationRequestCalls,
    };

    const { receipt, withdrawals } = await portal.prebuiltOps(single, batch).submit(bob);

    // The simulation, and then the signed withdrawals of the batch without the withdrawal before it.
    expect(buildFinalizationRequestCalls).toHaveBeenCalledTimes(2);
    expect(buildFinalizationRequestCalls).toHaveBeenLastCalledWith(withdrawals.slice(1).map(w => w.finalizationData));
    const recovered = await portal.recoverWithdrawals(alice, receipt.txHash);
    expect(recovered.map(w => w.finalizationData)).toEqual(withdrawals.map(w => w.finalizationData));
    expect(recovered.map(w => w.finalizationData.amount)).toEqual([7n, 10n, 11n, 12n, 13n]);
    expect(recovered.map(w => w.messageIndexInTx)).toEqual([0, 1, 2, 3, 4]);
    expect(recovered.map(w => w.memo)).toEqual([Buffer.alloc(0), ...memos]);
  });

  it('a change to the batch after the simulation does not change what the tx withdraws', async () => {
    await giveNotes(alice, [1_000n]);
    const batch: WithdrawBatchOperation = {
      kind: 'withdrawBatch',
      from: alice,
      executor: EthAddress.random(),
      userPayload: randomBytes(PAYLOAD_BYTES[1]),
      withdrawals: [3n, 7n, 9n].map(amount => ({ amount, proverTip: 0n })),
    };
    const buildFinalizationRequestCalls = jest.fn(() => {
      batch.withdrawals.pop();
      return [];
    });

    const { receipt, withdrawals } = await portal.prebuiltOps({ ...batch, buildFinalizationRequestCalls }).submit(bob);

    expect(buildFinalizationRequestCalls).toHaveBeenLastCalledWith(withdrawals.map(w => w.finalizationData));
    const recovered = await portal.recoverWithdrawals(alice, receipt.txHash);
    expect(recovered.map(w => w.finalizationData.amount)).toEqual([3n, 7n, 9n]);
  });

  it('the portal pays each withdrawal of a full batch on its own, from what a fresh wallet recovers', async () => {
    const recipient = EthAddress.fromString(`0x${'a11ce'.padStart(40, '0')}`);
    await giveNotes(alice, [1_000n]);
    const op = fullBatch({ from: alice, amount: 100n, payloadBytes: PAYLOAD_BYTES[2], executor: recipient });

    const initiation = await portal.prebuiltOps(op).submit(bob);
    expect(chunkCounts(op, initiation)).toEqual(Array(BATCH_SIZE).fill(2));
    const recovered = await expectRecovered(op, initiation);
    await rollupSetup.waitForReceiptProven(initiation.receipt);

    // Last to first: a withdrawal does not wait for the withdrawals before it.
    for (const [paid, k] of [...recovered.keys()].reverse().entries()) {
      await portal.finalizeWithdrawal({ ...initiation, withdrawals: recovered }, k);
      expect(await portal.getPublicTokenBalance(recipient)).toBe(op.withdrawals[k].amount * BigInt(paid + 1));
    }
  });
});
