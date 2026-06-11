import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import { buildProcessWithdrawalRequest } from '@oxide/oxide-client/atlatl/index.js';
import { getFrozenNotesRefundCandidates } from '@oxide/oxide-client/frozen_notes.js';

import { jest } from '@jest/globals';

import { PortalFactory } from './test_utils/portal_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;
const PROCESSOR_TIP = 30n;
const PROVER_TIP = 70n;
const NET_AMOUNT = DEPOSIT_AMOUNT - PROCESSOR_TIP - PROVER_TIP;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('e2e_tipped_withdrawal', () => {
  let rollupSetup: RollupSetup;
  let factory: PortalFactory;
  let accounts: AztecAddress[];
  let alice: AztecAddress;
  let bob: AztecAddress;
  let processorAddress: EthAddress;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    factory = new PortalFactory(rollupSetup);
    ({ accounts } = rollupSetup.context);
    [alice, bob] = accounts;
    processorAddress = EthAddress.fromString(rollupSetup.context.deployL1ContractsValues.l1Client.account.address);
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'pays L1 recipient the amount minus tips and leaves prover tip in the Portal escrow',
    async () => {
      const portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });
      expect(await portal.getPortalBalance()).toBe(0n);

      logger.info('Alice deposits and claims');
      const { messageSecret, event } = await portal.deposit(alice, DEPOSIT_AMOUNT);
      const { leafIndex: messageLeafIndex, messageKey } = event!;
      await rollupSetup.makeInboxMessageConsumable(messageKey);
      await portal.claim(alice, DEPOSIT_AMOUNT, messageSecret, messageLeafIndex, messageKey);
      expect(await portal.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT);
      expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT);

      logger.info('Alice transfers to Bob on L2');
      await portal.transfer(alice, bob, DEPOSIT_AMOUNT);
      expect(await portal.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT);

      const bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
      const processorBalanceBefore = await portal.getPublicTokenBalance(processorAddress);

      logger.info(
        `Bob initiates a withdraw of ${DEPOSIT_AMOUNT} with processorTip=${PROCESSOR_TIP}, proverTip=${PROVER_TIP}`,
      );
      const initiation = await portal.withdraw(bob, BOB_L1_RECIPIENT, DEPOSIT_AMOUNT, PROCESSOR_TIP, PROVER_TIP);
      await rollupSetup.waitForReceiptProven(initiation.receipt);

      expect(await portal.getPrivateBalance(bob)).toBe(0n);
      expect(await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(bobBalanceBefore);

      logger.info('Finalising on L1 through Pool.processWithdrawals');
      const archiveRoot = await rollupSetup.ensureArchiveRootForReceipt(initiation.receipt);
      const request = await buildProcessWithdrawalRequest(
        {
          portal: portal.portal,
          node: rollupSetup.context.aztecNode,
          signer: portal.signer,
          contract: portal.contract.address,
        },
        { txHash: initiation.receipt.txHash, archiveRoot, withdrawalIndex: 0 },
      );

      await portal.pool.processWithdrawals(portal.portal.address, [request], 0n, { waitForReceipt: true });

      // Recipient gets `amount - tips`; processor gets the processor tip; the prover tip stays
      // in escrow waiting for the future prover-claim flow.
      expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(NET_AMOUNT);
      expect((await portal.getPublicTokenBalance(processorAddress)) - processorBalanceBefore).toBe(PROCESSOR_TIP);
      expect(await portal.getPortalBalance()).toBe(PROVER_TIP);
    },
    TIMEOUT,
  );

  // The three refund flows below each dispatch through `Pool.processWithdrawals` rather than
  // calling the portal directly: with a non-zero `processorTip` the portal's
  // `_enforceDirectCallRule` rejects direct calls, so the Pool dispatch path is the only way to
  // finalize a tipped refund. Each test asserts the same accounting shape as the tipped-withdrawal
  // test above: the L1 recipient receives `amount - processorTip`, the Pool ships the processor
  // tip to `msg.sender` out of the Portal's escrow via `release`, and the residual escrow equals
  // whatever was left unmoved.

  it(
    'frozen-notes refund with processor tip: recipient nets amount minus tip, processor receives the tip',
    async () => {
      const portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });

      logger.info('Bob deposits and claims so he has a private note to escape');
      const deposit = await portal.deposit(bob, DEPOSIT_AMOUNT);
      await rollupSetup.makeInboxMessageConsumable(deposit.event!.messageKey);
      const claimReceipt = await portal.claim(
        bob,
        DEPOSIT_AMOUNT,
        deposit.messageSecret,
        deposit.event!.leafIndex,
        deposit.event!.messageKey,
      );
      expect(await portal.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT);
      expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT);

      // The freeze must capture an archive that includes Bob's claim block — the note he is about
      // to escape was created in that block.
      await rollupSetup.waitForReceiptProven(claimReceipt);

      logger.info('Freezing the portal');
      await portal.freeze();

      const bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
      const processorBalanceBefore = await portal.getPublicTokenBalance(processorAddress);

      logger.info(`Bob refunds his frozen note via the Pool with processorTip=${PROCESSOR_TIP}`);
      const notes = await getFrozenNotesRefundCandidates(portal.contract, bob);
      expect(notes).toHaveLength(1);
      await portal.processRefundFrozenNotes({
        owner: bob,
        l1Recipient: BOB_L1_RECIPIENT,
        notes,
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

  it(
    'frozen-deposit refund with processor tip: recipient nets amount minus tip, processor receives the tip',
    async () => {
      // Bob's deposit must be in the proven L2 message tree at freeze time but unclaimed. Alice
      // serves as a separate anchor depositor: she deposits and claims, and waiting for her claim
      // to prove also proves the earlier block that absorbed Bob's deposit message.
      const ANCHOR_AMOUNT = 100n;
      const portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT + ANCHOR_AMOUNT });

      logger.info('Alice deposits and Bob deposits (Bob never claims)');
      const aliceDeposit = await portal.deposit(alice, ANCHOR_AMOUNT);
      const bobDeposit = await portal.deposit(bob, DEPOSIT_AMOUNT);
      await rollupSetup.makeInboxMessageConsumable(aliceDeposit.event!.messageKey, bobDeposit.event!.messageKey);

      logger.info("Alice claims so her claim's block provides the proven anchor for the freeze archive");
      const anchorClaimReceipt = await portal.claim(
        alice,
        ANCHOR_AMOUNT,
        aliceDeposit.messageSecret,
        aliceDeposit.event!.leafIndex,
        aliceDeposit.event!.messageKey,
      );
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
        messageSecret: bobDeposit.messageSecret,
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

  it(
    'unprocessed-deposit refund with processor tip: recipient nets amount minus tip, processor receives the tip',
    async () => {
      const portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });

      logger.info("Bob deposits; the inbox subtree is absorbed but Bob's deposit never lands in the proven L2 tree");
      const deposit = await portal.deposit(bob, DEPOSIT_AMOUNT);
      expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT);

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

      logger.info(`Bob refunds his unprocessed deposit via the Pool with processorTip=${PROCESSOR_TIP}`);
      await portal.processRefundUnprocessedDeposit({
        l1Recipient: BOB_L1_RECIPIENT,
        amount: DEPOSIT_AMOUNT,
        processorTip: PROCESSOR_TIP,
        messageSecret: deposit.messageSecret,
        l2Recipient: bob,
        messageLeafIndex: deposit.event!.leafIndex,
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
