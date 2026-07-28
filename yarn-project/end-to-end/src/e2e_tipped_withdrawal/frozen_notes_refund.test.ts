import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import { getRefundableFrozenNotes } from '@oxide/oxide-client/frozen_notes.js';

import { jest } from '@jest/globals';

import { PortalFactory } from '../test_utils/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;
const PROCESSOR_TIP = 30n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('tipped frozen-notes refund', () => {
  let rollupSetup: RollupSetup;
  let alice: AztecAddress;
  let bob: AztecAddress;
  let processorAddress: EthAddress;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    [alice, bob] = rollupSetup.context.accounts;
    processorAddress = EthAddress.fromString(rollupSetup.context.deployL1ContractsValues.l1Client.account.address);
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'frozen-notes refund with processor tip: recipient nets amount minus tip, processor receives the tip',
    async () => {
      const portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT });

      logger.info('Materializing a settled note owned by Bob for him to refund');
      // To get a note from deposit we need to transfer
      const depositSecret = Fr.random();
      const deposit = await portal.deposit(alice, DEPOSIT_AMOUNT, depositSecret);
      await rollupSetup.makeInboxMessageConsumable(deposit.event!.messageKey);
      await portal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT, depositSecret, deposit.event!.leafIndex);
      const materializeReceipt = await portal.transfer(alice, bob, DEPOSIT_AMOUNT);
      expect(await portal.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT);
      expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT);

      // The freeze must capture an archive that includes the block that settled Bob's note — the note he is about to
      // refund was created in that block.
      await rollupSetup.waitForReceiptProven(materializeReceipt);

      logger.info('Freezing the portal');
      await portal.freeze();

      const bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
      const processorBalanceBefore = await portal.getPublicTokenBalance(processorAddress);

      logger.info(`Bob refunds his frozen note via the Pool with processorTip=${PROCESSOR_TIP}`);
      const notesToRefund = await getRefundableFrozenNotes(
        portal.portal,
        portal.contract,
        rollupSetup.context.aztecNode,
        bob,
        portal.resolveSpendMetadata,
      );
      expect(notesToRefund).toHaveLength(1);
      await portal.processRefundFrozenNotes({
        owner: bob,
        l1Recipient: BOB_L1_RECIPIENT,
        notesToRefund,
        processorTip: PROCESSOR_TIP,
      });

      expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(
        DEPOSIT_AMOUNT - PROCESSOR_TIP,
      );
      expect((await portal.getPublicTokenBalance(processorAddress)) - processorBalanceBefore).toBe(PROCESSOR_TIP);
      expect(await portal.getPortalBalance()).toBe(0n);
    },
    TIMEOUT,
  );
});
