import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';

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

const logger = getLogger();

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
 */
export class FrozenPortalFixture {
  private constructor(
    readonly portal: Portal,
    /** The owner of the frozen note. */
    readonly noteOwner: AztecAddress,
    readonly frozenNoteAmount: bigint,
    readonly frozenDeposit: DepositHandle,
    readonly unprocessedDeposit: DepositHandle,
  ) {}

  static async create(
    rollupSetup: RollupSetup,
    { amounts }: { amounts: FrozenPortalAmounts },
  ): Promise<FrozenPortalFixture> {
    const { accounts } = rollupSetup.context;
    if (accounts.length < 4) {
      throw new Error(`FrozenPortalFixture needs 4 accounts, but the rollup has ${accounts.length}`);
    }
    const [anchorSender, noteOwner, frozenDepositRecipient, unprocessedDepositRecipient] = accounts;
    const total = amounts.frozenNote + amounts.frozenDeposit + amounts.unprocessedDeposit;
    const portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: total });

    logger.info('Depositing the frozen note and the frozen deposit');
    const noteDeposit = await portal.depositFor(anchorSender, amounts.frozenNote);
    const frozenDeposit = await portal.depositFor(frozenDepositRecipient, amounts.frozenDeposit);
    await rollupSetup.makeInboxMessageConsumable(noteDeposit.messageKey, frozenDeposit.messageKey);

    logger.info('Transferring the note to its owner and proving the transfer as the anchor');
    await portal.store(noteDeposit);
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

    return new FrozenPortalFixture(portal, noteOwner, amounts.frozenNote, frozenDeposit, unprocessedDeposit);
  }
}
