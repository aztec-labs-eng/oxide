import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import { jest } from '@jest/globals';

import { PortalFactory } from '../test_utils/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;
const PROCESSOR_TIP = 30n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('tipped frozen-deposit refund', () => {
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
    'frozen-deposit refund with processor tip: recipient nets amount minus tip, processor receives the tip',
    async () => {
      // Bob's deposit must be in the proven L2 message tree at freeze time but unclaimed. Alice
      // serves as a separate anchor depositor: she deposits and claims, and waiting for her claim
      // to prove also proves the earlier block that absorbed Bob's deposit message.
      const ANCHOR_AMOUNT = 100n;
      const portal = await new PortalFactory(rollupSetup).deployPortal({
        mintAmount: DEPOSIT_AMOUNT + ANCHOR_AMOUNT,
      });

      logger.info('Alice deposits and Bob deposits (Bob never claims)');
      const aliceSecret = Fr.random();
      const bobSecret = Fr.random();
      const aliceDeposit = await portal.deposit(alice, ANCHOR_AMOUNT, aliceSecret);
      const bobDeposit = await portal.deposit(bob, DEPOSIT_AMOUNT, bobSecret);
      await rollupSetup.makeInboxMessageConsumable(aliceDeposit.event!.messageKey, bobDeposit.event!.messageKey);

      logger.info("Alice claims so her claim's block provides the proven anchor for the freeze archive");
      await portal.storeUnclaimedDeposit(alice, ANCHOR_AMOUNT, aliceSecret, aliceDeposit.event!.leafIndex);
      const anchorClaimReceipt = await portal.transfer(alice, bob, ANCHOR_AMOUNT);
      await rollupSetup.waitForReceiptProven(anchorClaimReceipt);

      logger.info('Freezing the portal');
      await portal.freeze();

      const bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
      const processorBalanceBefore = await portal.getPublicTokenBalance(processorAddress);

      logger.info(`Bob refunds his frozen deposit via the Pool with processorTip=${PROCESSOR_TIP}`);
      await portal.processRefundFrozenDeposit({
        l1Recipient: BOB_L1_RECIPIENT,
        amount: DEPOSIT_AMOUNT,
        processorTip: PROCESSOR_TIP,
        sharedSecretSalt: bobSecret,
        l2Recipient: bob,
        messageKey: bobDeposit.event!.messageKey,
        messageLeafIndex: bobDeposit.event!.leafIndex,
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
