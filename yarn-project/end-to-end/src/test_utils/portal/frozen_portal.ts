import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { APP_MAX_CALLS } from '@aztec-labs/entrypoints/encoding';

import { MAX_FROZEN_DEPOSITS_PER_REFUND, MAX_FROZEN_NOTES_PER_REFUND } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { expect } from '@jest/globals';

import type { RollupSetup } from '../rollup/rollup_setup.js';
import type { DepositHandle, Portal } from './portal.js';
import { PortalFactory } from './portal_factory.js';

/** The amount of each refundable item in a {@link FrozenPortalFixture}. */
export interface FrozenPortalAmounts {
  frozenNote: bigint;
  frozenDeposit: bigint;
  unprocessedDeposit: bigint;
}

/**
 * The first amount of each full batch in a {@link FrozenPortalFixture}. Each next item of a batch is 1 more, so that
 * no two items have the same amount.
 */
export interface FullBatchAmounts {
  firstNote: bigint;
  firstDeposit: bigint;
}

/** The full batches of a {@link FrozenPortalFixture}: as many items as one refund proof holds. */
export interface FullBatches {
  /** The owner of `MAX_FROZEN_NOTES_PER_REFUND` frozen notes. */
  noteOwner: AztecAddress;
  /** `MAX_FROZEN_DEPOSITS_PER_REFUND` frozen deposits to the frozen-deposit recipient. */
  deposits: DepositHandle[];
}

const logger = getLogger();

function batchAmounts(first: bigint, count: number): bigint[] {
  return Array.from({ length: count }, (_, i) => first + BigInt(i));
}

function sum(amounts: bigint[]): bigint {
  return amounts.reduce((total, amount) => total + amount, 0n);
}

/**
 * A frozen portal that holds one item of each refund kind. At the freeze:
 *
 * 1. One proven anchor holds the frozen note and the frozen deposit. The note owner received the note by transfer.
 *    The frozen deposit's message is in the proven L1-to-L2 message tree, and nobody stored the deposit.
 * 2. After the anchor, the unprocessed deposit was made, and its Inbox checkpoint closed without more proving. Its
 *    message is in the L1 Inbox tree but in no proven L2 block.
 *
 * It uses the first four accounts of the rollup: the sender of the anchor transfer, the note owner, the
 * frozen-deposit recipient and the unprocessed-deposit recipient.
 *
 * With `fullBatchAmounts`, the anchor also holds one full batch of frozen notes and one full batch of frozen deposits.
 * The fifth account of the rollup owns the notes, and the frozen-deposit recipient receives the deposits.
 */
export class FrozenPortalFixture {
  private constructor(
    readonly portal: Portal,
    /** The owner of the frozen note. */
    readonly noteOwner: AztecAddress,
    readonly frozenNoteAmount: bigint,
    readonly frozenDeposit: DepositHandle,
    readonly unprocessedDeposit: DepositHandle,
    /** Set only when `create` got `fullBatchAmounts`. */
    readonly fullBatches: FullBatches | undefined,
  ) {}

  static async create(
    rollupSetup: RollupSetup,
    { amounts, fullBatchAmounts }: { amounts: FrozenPortalAmounts; fullBatchAmounts?: FullBatchAmounts },
  ): Promise<FrozenPortalFixture> {
    const { accounts } = rollupSetup.context;
    const requiredAccounts = fullBatchAmounts ? 5 : 4;
    if (accounts.length < requiredAccounts) {
      throw new Error(`FrozenPortalFixture needs ${requiredAccounts} accounts, but the rollup has ${accounts.length}`);
    }
    const [anchorSender, noteOwner, frozenDepositRecipient, unprocessedDepositRecipient, fullBatchNoteOwner] = accounts;
    const fullBatchNoteAmounts = fullBatchAmounts
      ? batchAmounts(fullBatchAmounts.firstNote, MAX_FROZEN_NOTES_PER_REFUND)
      : [];
    const fullBatchDepositAmounts = fullBatchAmounts
      ? batchAmounts(fullBatchAmounts.firstDeposit, MAX_FROZEN_DEPOSITS_PER_REFUND)
      : [];
    const total =
      amounts.frozenNote +
      amounts.frozenDeposit +
      amounts.unprocessedDeposit +
      sum(fullBatchNoteAmounts) +
      sum(fullBatchDepositAmounts);
    const portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: total });

    logger.info('Depositing the frozen notes and the frozen deposits');
    const noteDeposit = await portal.depositFor(anchorSender, amounts.frozenNote + sum(fullBatchNoteAmounts));
    const frozenDeposit = await portal.depositFor(frozenDepositRecipient, amounts.frozenDeposit);
    const fullBatchDeposits: DepositHandle[] = [];
    for (const amount of fullBatchDepositAmounts) {
      fullBatchDeposits.push(await portal.depositFor(frozenDepositRecipient, amount));
    }
    await rollupSetup.makeInboxMessageConsumable(
      noteDeposit.messageKey,
      frozenDeposit.messageKey,
      ...fullBatchDeposits.map(deposit => deposit.messageKey),
    );
    await portal.store(noteDeposit);

    if (fullBatchAmounts) {
      logger.info(`Transferring a full batch of ${MAX_FROZEN_NOTES_PER_REFUND} notes to their owner`);
      // Each transfer mints one note for the owner. The account entrypoint takes at most `APP_MAX_CALLS` calls and
      // the send adds `publish_da`, so a tx holds one transfer fewer.
      const transfersPerTx = APP_MAX_CALLS - 1;
      for (let i = 0; i < fullBatchNoteAmounts.length; i += transfersPerTx) {
        for (const amount of fullBatchNoteAmounts.slice(i, i + transfersPerTx)) {
          portal.transferOps(anchorSender, fullBatchNoteOwner!, amount);
        }
        await portal.submit(anchorSender);
      }
      expect(await portal.getPrivateBalance(fullBatchNoteOwner!)).toBe(sum(fullBatchNoteAmounts));
    }

    logger.info('Transferring the note to its owner and proving the transfer as the anchor');
    const anchorReceipt = await portal.transfer(anchorSender, noteOwner, amounts.frozenNote);
    expect(await portal.getPrivateBalance(noteOwner)).toBe(amounts.frozenNote);
    await rollupSetup.waitForReceiptProven(anchorReceipt);

    logger.info('Depositing the unprocessed deposit and letting an L2 block insert it without proving');
    const unprocessedDeposit = await portal.depositFor(unprocessedDepositRecipient, amounts.unprocessedDeposit);
    await rollupSetup.makeInboxMessageConsumable(unprocessedDeposit.messageKey);
    expect(await rollupSetup.isL1ToL2MessageProven(unprocessedDeposit.messageKey)).toBe(false);
    expect(await portal.getPortalBalance()).toBe(total);

    logger.info('Freezing the portal');
    await portal.freeze();
    expect(await portal.refundableFrozenNotes(noteOwner)).toHaveLength(1);
    if (fullBatchAmounts) {
      expect(await portal.refundableFrozenNotes(fullBatchNoteOwner!)).toHaveLength(MAX_FROZEN_NOTES_PER_REFUND);
    }

    return new FrozenPortalFixture(
      portal,
      noteOwner,
      amounts.frozenNote,
      frozenDeposit,
      unprocessedDeposit,
      fullBatchAmounts ? { noteOwner: fullBatchNoteOwner!, deposits: fullBatchDeposits } : undefined,
    );
  }
}
