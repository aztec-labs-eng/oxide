import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import { jest } from '@jest/globals';

import { PortalFactory } from '../test_utils/portal/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;
const PROCESSOR_TIP = 30n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('tipped unprocessed-deposit refund', () => {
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
    'unprocessed-deposit refund with processor tip: recipient nets amount minus tip, processor receives the tip',
    async () => {
      // The TEE proves the freeze anchor is the right-most leaf of a proven archive, so the freeze
      // must capture a non-genesis proven checkpoint. Alice serves as the anchor depositor: she
      // deposits and spends before Bob deposits, and her proven spend provides that anchor.
      const ANCHOR_AMOUNT = 100n;
      const portal = await new PortalFactory(rollupSetup).deployPortal({
        mintAmount: DEPOSIT_AMOUNT + ANCHOR_AMOUNT,
      });

      logger.info('Alice deposits and spends so the freeze has a proven anchor block');
      const aliceSecret = Fr.random();
      const aliceDeposit = await portal.deposit(alice, ANCHOR_AMOUNT, aliceSecret);
      await rollupSetup.makeInboxMessageConsumable(aliceDeposit.event!.messageKey);
      await portal.storeDeposit(alice, ANCHOR_AMOUNT, aliceSecret, aliceDeposit.event!.leafIndex);
      const anchorSpendReceipt = await portal.transfer(alice, bob, ANCHOR_AMOUNT);
      await rollupSetup.waitForReceiptProven(anchorSpendReceipt);

      logger.info("Bob deposits; the inbox subtree is absorbed but Bob's deposit never lands in the proven L2 tree");
      const depositSecret = Fr.random();
      const deposit = await portal.deposit(bob, DEPOSIT_AMOUNT, depositSecret);
      expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT + ANCHOR_AMOUNT);

      // Advance L2 (unproven) blocks until the inbox in-progress moves past Bob's deposit's
      // subtree. The freeze archive captures the rollup's *proven* state, which still doesn't
      // contain Bob's deposit message — that's the unprocessed-deposit-refund precondition.
      const SUBTREE_SIZE = 1024n;
      const depositCheckpoint = deposit.event!.leafIndex / SUBTREE_SIZE + 1n;
      while ((await portal.getInboxInProgress()) <= depositCheckpoint) {
        await rollupSetup.advanceL2Block();
      }

      logger.info('Freezing the portal');
      await portal.freeze();

      const bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
      const processorBalanceBefore = await portal.getPublicTokenBalance(processorAddress);

      logger.info(`Bob refunds his unprocessed deposit via the Portal with processorTip=${PROCESSOR_TIP}`);
      await portal.refundUnprocessedDeposit({
        l1Recipient: BOB_L1_RECIPIENT,
        amount: DEPOSIT_AMOUNT,
        processorTip: PROCESSOR_TIP,
        sharedSecretSalt: depositSecret,
        l2Recipient: bob,
        messageLeafIndex: deposit.event!.leafIndex,
      });

      expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(
        DEPOSIT_AMOUNT - PROCESSOR_TIP,
      );
      expect((await portal.getPublicTokenBalance(processorAddress)) - processorBalanceBefore).toBe(PROCESSOR_TIP);
      // Bob's deposit drained out (minus tip); the portal still escrows Alice's anchor deposit.
      expect(await portal.getPortalBalance()).toBe(ANCHOR_AMOUNT);
    },
    TIMEOUT,
  );
});
