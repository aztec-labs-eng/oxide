import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import type { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import type { TxReceipt } from '@aztec/stdlib/tx';

import {
  buildProcessRefundWithdrawalRequest,
  buildProcessWithdrawalRequest,
  buildProverClaim,
  buildRefundProverClaim,
} from '@oxide/oxide-client/atlatl/index.js';
import { getFrozenNotesRefundCandidates } from '@oxide/oxide-client/frozen_notes.js';

import { jest } from '@jest/globals';

import { Portal } from './test_utils/portal.js';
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

  describe('Regular withdrawal', () => {
    let portal: Portal;
    let receipt: TxReceipt;
    let archiveRoot: Awaited<ReturnType<RollupSetup['ensureArchiveRootForReceipt']>>;
    let bobBalanceBefore: bigint;
    let processorBalanceBefore: bigint;

    beforeAll(async () => {
      portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });

      logger.info('Alice deposits');
      const { messageSecret, event } = await portal.deposit(alice, DEPOSIT_AMOUNT);
      const { leafIndex: messageLeafIndex, messageKey } = event!;
      await rollupSetup.makeInboxMessageConsumable(messageKey);
      await portal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT, messageSecret, messageLeafIndex);

      bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
      processorBalanceBefore = await portal.getPublicTokenBalance(processorAddress);

      logger.info(
        `Alice initiates a withdraw of ${DEPOSIT_AMOUNT} with processorTip=${PROCESSOR_TIP}, proverTip=${PROVER_TIP}, lazily claiming the deposit`,
      );
      const initiation = await portal.withdraw(alice, BOB_L1_RECIPIENT, DEPOSIT_AMOUNT, PROCESSOR_TIP, PROVER_TIP);
      await rollupSetup.waitForReceiptProven(initiation.receipt);
      receipt = initiation.receipt;
      archiveRoot = await rollupSetup.ensureArchiveRootForReceipt(receipt);
    }, TIMEOUT);

    it(
      'pays L1 recipient the amount minus tips and releases the escrowed processor tip through Pool',
      async () => {
        logger.info('Finalising on L1 through Pool.processWithdrawals');
        const request = await buildProcessWithdrawalRequest(
          {
            portal: portal.portal,
            node: rollupSetup.context.aztecNode,
            signer: portal.signer,
            contract: portal.contract.address,
          },
          { txHash: receipt.txHash, archiveRoot, withdrawalIndex: 0 },
        );

        await portal.pool.processWithdrawals(portal.portal.address, portal.subsidyManagerAddress, [request], 0n, {
          waitForReceipt: true,
        });

        expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(NET_AMOUNT);
        expect((await portal.getPublicTokenBalance(processorAddress)) - processorBalanceBefore).toBe(PROCESSOR_TIP);
        expect(await portal.getPortalBalance()).toBe(PROVER_TIP);
      },
      TIMEOUT,
    );

    it(
      'releases the escrowed prover tip through Pool',
      async () => {
        logger.info('Resolving prover address + proof length from rollup events / hasSubmitted');
        const { prover, proofLength } = await rollupSetup.findProverSubmissionForReceipt(receipt);
        const proverBalanceBefore = await portal.getPublicTokenBalance(prover);

        logger.info(`Claiming prover tip on behalf of ${prover.toString()} (proofLength=${proofLength})`);
        const proverClaim = await buildProverClaim(
          {
            portal: portal.portal,
            node: rollupSetup.context.aztecNode,
            signer: portal.signer,
            contract: portal.contract.address,
          },
          { txHash: receipt.txHash, archiveRoot, withdrawalIndex: 0, prover, proofLength },
        );
        await portal.pool.processProverClaims(
          portal.portal.address,
          portal.subsidyManagerAddress,
          prover,
          [proverClaim],
          0n,
          { waitForReceipt: true },
        );

        expect((await portal.getPublicTokenBalance(prover)) - proverBalanceBefore).toBe(PROVER_TIP);
        expect(await portal.getPortalBalance()).toBe(0n);
      },
      TIMEOUT,
    );
  });

  describe('Refund withdrawal', () => {
    let portal: Portal;
    let receipt: TxReceipt;
    let freezeArchiveRoot: Fr;
    let bobBalanceBefore: bigint;
    let processorBalanceBefore: bigint;

    beforeAll(async () => {
      portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });

      logger.info('Alice deposits');
      const { messageSecret, event } = await portal.deposit(alice, DEPOSIT_AMOUNT);
      const { leafIndex: messageLeafIndex, messageKey } = event!;
      await rollupSetup.makeInboxMessageConsumable(messageKey);
      await portal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT, messageSecret, messageLeafIndex);

      bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
      processorBalanceBefore = await portal.getPublicTokenBalance(processorAddress);

      logger.info(
        `Alice initiates a withdraw of ${DEPOSIT_AMOUNT} with processorTip=${PROCESSOR_TIP}, proverTip=${PROVER_TIP}`,
      );
      const initiation = await portal.withdraw(alice, BOB_L1_RECIPIENT, DEPOSIT_AMOUNT, PROCESSOR_TIP, PROVER_TIP);
      await rollupSetup.waitForReceiptProven(initiation.receipt);
      receipt = initiation.receipt;

      logger.info('Freezing the Portal — refund branch becomes the only path for this epoch');
      freezeArchiveRoot = await portal.freeze();
      // Freeze captures the current proven checkpoint without producing an L2 block, so no
      // witness-reference successor exists yet. Nudge the sequencer before `resolveArchive` in
      // the refund builders runs.
      await portal.ensureFreezeArchiveResolvable();
    }, TIMEOUT);

    it(
      'pays L1 recipient the amount minus tips and releases the escrowed processor tip through Pool',
      async () => {
        logger.info('Finalising on L1 through Pool.processWithdrawals (refund branch)');
        const request = await buildProcessRefundWithdrawalRequest(
          {
            portal: portal.portal,
            node: rollupSetup.context.aztecNode,
            signer: portal.signer,
            contract: portal.contract.address,
          },
          { txHash: receipt.txHash, archiveRoot: freezeArchiveRoot, withdrawalIndex: 0 },
        );

        await portal.pool.processWithdrawals(portal.portal.address, portal.subsidyManagerAddress, [request], 0n, {
          waitForReceipt: true,
        });

        expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(NET_AMOUNT);
        expect((await portal.getPublicTokenBalance(processorAddress)) - processorBalanceBefore).toBe(PROCESSOR_TIP);
        expect(await portal.getPortalBalance()).toBe(PROVER_TIP);
      },
      TIMEOUT,
    );

    it(
      'releases the escrowed prover tip through Pool',
      async () => {
        logger.info('Resolving prover address + proof length from rollup events / hasSubmitted');
        const { prover, proofLength } = await rollupSetup.findProverSubmissionForReceipt(receipt);
        const proverBalanceBefore = await portal.getPublicTokenBalance(prover);

        logger.info(`Building refund prover claim for ${prover.toString()} (proofLength=${proofLength})`);
        const proverClaim = await buildRefundProverClaim(
          {
            portal: portal.portal,
            node: rollupSetup.context.aztecNode,
            signer: portal.signer,
            contract: portal.contract.address,
          },
          { txHash: receipt.txHash, archiveRoot: freezeArchiveRoot, withdrawalIndex: 0, prover, proofLength },
        );
        await portal.pool.processProverClaims(
          portal.portal.address,
          portal.subsidyManagerAddress,
          prover,
          [proverClaim],
          0n,
          { waitForReceipt: true },
        );

        expect((await portal.getPublicTokenBalance(prover)) - proverBalanceBefore).toBe(PROVER_TIP);
        expect(await portal.getPortalBalance()).toBe(0n);
      },
      TIMEOUT,
    );
  });

  it(
    'frozen-notes refund with processor tip: recipient nets amount minus tip, processor receives the tip',
    async () => {
      const portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });

      logger.info('Materializing a settled note owned by Bob for him to escape');
      // The frozen-notes refund escapes a settled *note*. A deposit only becomes a note by being spent into a
      // transfer whose recipient is the owner, so the deposit goes to Alice (Bob's counterparty) and she forwards
      // the full amount to Bob with a single transfer: that transfer lazily claims the deposit and settles a note
      // of the same value owned by Bob.
      const deposit = await portal.deposit(alice, DEPOSIT_AMOUNT);
      await rollupSetup.makeInboxMessageConsumable(deposit.event!.messageKey);
      await portal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT, deposit.messageSecret, deposit.event!.leafIndex);
      const materializeReceipt = await portal.transfer(alice, bob, DEPOSIT_AMOUNT);
      expect(await portal.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT);
      expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT);

      // The freeze must capture an archive that includes the block that settled Bob's note — the
      // note he is about to escape was created in that block.
      await rollupSetup.waitForReceiptProven(materializeReceipt);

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
      // Storing the deposit is a PXE-only record; a spend lazily claims it and produces the L2
      // block that serves as the proven anchor. Waiting for that block to prove also proves the
      // earlier block that absorbed Bob's deposit message.
      await portal.storeUnclaimedDeposit(
        alice,
        ANCHOR_AMOUNT,
        aliceDeposit.messageSecret,
        aliceDeposit.event!.leafIndex,
      );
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
