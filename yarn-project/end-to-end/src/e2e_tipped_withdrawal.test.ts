import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import type { ViemClient } from '@aztec/ethereum/types';
import type { TxReceipt } from '@aztec/stdlib/tx';

import { PoolContract } from '@oxide/l1-contracts';
import {
  buildProcessRefundWithdrawalRequest,
  buildProcessWithdrawalRequest,
  buildProverClaim,
  buildRefundProverClaim,
} from '@oxide/oxide-client/atlatl/index.js';
import { getRefundableFrozenNotes } from '@oxide/oxide-client/frozen_notes.js';

import { jest } from '@jest/globals';
import { createWalletClient, custom, publicActions } from 'viem';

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

  /** Pool wrapper whose transactions are sent from `prover` (impersonated on anvil) — the Pool
   *  pays prover-claim rewards to the sender and checks its proof-submission eligibility. */
  async function poolAsProver(pool: PoolContract, prover: EthAddress): Promise<PoolContract> {
    const { cheatCodes, deployL1ContractsValues } = rollupSetup.context;
    await cheatCodes.eth.startImpersonating(prover);
    await cheatCodes.eth.setBalance(prover, 10n ** 20n);
    const l1Client = deployL1ContractsValues.l1Client;
    const proverClient = createWalletClient({
      account: prover.toString(),
      chain: l1Client.chain,
      transport: custom(l1Client.transport),
    }).extend(publicActions);
    return new PoolContract(proverClient as unknown as ViemClient, pool.address);
  }

  describe('Regular withdrawal', () => {
    let portal: Portal;
    let receipt: TxReceipt;
    let archiveRoot: Fr;
    let bobBalanceBefore: bigint;
    let processorBalanceBefore: bigint;

    beforeAll(async () => {
      portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });

      logger.info('Alice deposits');
      const messageSecret = Fr.random();
      const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, messageSecret);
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
      archiveRoot = await rollupSetup.getArchiveRootForReceipt(receipt);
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
            l2Token: portal.contract.address,
          },
          { txHash: receipt.txHash, archiveRoot, withdrawalIndex: 0 },
        );

        await portal.pool.processWithdrawals(
          portal.portal.address,
          portal.subsidyManagerAddress,
          [request],
          { perOp: 0n, batch: 0n },
          {
            waitForReceipt: true,
          },
        );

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

        logger.info(`Claiming prover tip as ${prover.toString()} (proofLength=${proofLength})`);
        const proverClaim = await buildProverClaim(
          {
            portal: portal.portal,
            node: rollupSetup.context.aztecNode,
            signer: portal.signer,
            l2Token: portal.contract.address,
          },
          { txHash: receipt.txHash, archiveRoot, withdrawalIndex: 0, proofLength },
        );
        await rollupSetup.seedFirstProverCapture(
          portal.pool.address,
          BigInt(proverClaim.subsidyContext.checkpointNumber),
          prover,
        );
        const proverPool = await poolAsProver(portal.pool, prover);
        await proverPool.processProverClaims(
          portal.portal.address,
          portal.subsidyManagerAddress,
          [proverClaim],
          { perOp: 0n, batch: 0n },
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
      const messageSecret = Fr.random();
      const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, messageSecret);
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
            l2Token: portal.contract.address,
          },
          { txHash: receipt.txHash, archiveRoot: freezeArchiveRoot, withdrawalIndex: 0 },
        );

        await portal.pool.processWithdrawals(
          portal.portal.address,
          portal.subsidyManagerAddress,
          [request],
          { perOp: 0n, batch: 0n },
          {
            waitForReceipt: true,
          },
        );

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
            l2Token: portal.contract.address,
          },
          { txHash: receipt.txHash, archiveRoot: freezeArchiveRoot, withdrawalIndex: 0, proofLength },
        );
        await rollupSetup.seedFirstProverCapture(
          portal.pool.address,
          BigInt(proverClaim.subsidyContext.checkpointNumber),
          prover,
        );
        const proverPool = await poolAsProver(portal.pool, prover);
        await proverPool.processProverClaims(
          portal.portal.address,
          portal.subsidyManagerAddress,
          [proverClaim],
          { perOp: 0n, batch: 0n },
          { waitForReceipt: true },
        );

        expect((await portal.getPublicTokenBalance(prover)) - proverBalanceBefore).toBe(PROVER_TIP);
        expect(await portal.getPortalBalance()).toBe(0n);
      },
      TIMEOUT,
    );
  });

  it(
    'refund prover claim succeeds for a withdrawal proven at an earlier checkpoint than the freeze checkpoint',
    async () => {
      const portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });

      // Start from a clean epoch boundary so the burn lands early in a fresh 32-slot epoch, leaving
      // room to advance more checkpoints before the epoch ends.
      await rollupSetup.context.cheatCodes.rollup.advanceToNextEpoch();
      await rollupSetup.context.cheatCodes.rollup.markAsProven();

      logger.info('Alice deposits and withdraws');
      const messageSecret = Fr.random();
      const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, messageSecret);
      await rollupSetup.makeInboxMessageConsumable(event!.messageKey);
      await portal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT, messageSecret, event!.leafIndex);

      const initiation = await portal.withdraw(alice, BOB_L1_RECIPIENT, DEPOSIT_AMOUNT, PROCESSOR_TIP, PROVER_TIP);
      const receipt = initiation.receipt;
      const burnBlock = await rollupSetup.context.aztecNode.getBlock(receipt.blockNumber!);
      const burnCheckpoint = burnBlock!.checkpointNumber;

      // Add later checkpoints in the same epoch so the freeze snapshots strictly after the burn.
      await rollupSetup.advanceL2Block(2);

      // Prove the epoch (covers the burn and the later blocks) and freeze at the proven tip.
      await rollupSetup.waitForReceiptProven(receipt);
      const freezeArchiveRoot = await portal.freeze();

      // Precondition: the freeze checkpoint must sit strictly after the burn's checkpoint in the same
      // epoch — it's what this test is for.
      const freezeCheckpoint = await portal.portal.getFreezeCheckpointNumber();
      const freezeEpoch = await portal.portal.getFreezeEpochNumber();
      const burnEpoch = await rollupSetup.rollup.getEpochNumberForCheckpoint(burnCheckpoint);
      expect(Number(freezeCheckpoint)).toBeGreaterThan(Number(burnCheckpoint));
      expect(Number(freezeEpoch)).toBe(Number(burnEpoch));

      logger.info('Building refund prover claim for the earlier-checkpoint withdrawal');
      const { prover, proofLength } = await rollupSetup.findProverSubmissionForReceipt(receipt);
      const proverBalanceBefore = await portal.getPublicTokenBalance(prover);

      const proverClaim = await buildRefundProverClaim(
        {
          portal: portal.portal,
          node: rollupSetup.context.aztecNode,
          signer: portal.signer,
          l2Token: portal.contract.address,
        },
        { txHash: receipt.txHash, archiveRoot: freezeArchiveRoot, withdrawalIndex: 0, proofLength },
      );

      // The reward record must carry the burn's own checkpoint, not the freeze snapshot's.
      expect(Number(proverClaim.subsidyContext.checkpointNumber)).toBe(Number(burnCheckpoint));

      await rollupSetup.seedFirstProverCapture(
        portal.pool.address,
        BigInt(proverClaim.subsidyContext.checkpointNumber),
        prover,
      );
      const proverPool = await poolAsProver(portal.pool, prover);
      await proverPool.processProverClaims(
        portal.portal.address,
        portal.subsidyManagerAddress,
        [proverClaim],
        { perOp: 0n, batch: 0n },
        { waitForReceipt: true },
      );

      expect((await portal.getPublicTokenBalance(prover)) - proverBalanceBefore).toBe(PROVER_TIP);
    },
    TIMEOUT,
  );

  it(
    'frozen-notes refund with processor tip: recipient nets amount minus tip, processor receives the tip',
    async () => {
      const portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });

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

  it(
    'frozen-deposit refund with processor tip: recipient nets amount minus tip, processor receives the tip',
    async () => {
      // Bob's deposit must be in the proven L2 message tree at freeze time but unclaimed. Alice
      // serves as a separate anchor depositor: she deposits and claims, and waiting for her claim
      // to prove also proves the earlier block that absorbed Bob's deposit message.
      const ANCHOR_AMOUNT = 100n;
      const portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT + ANCHOR_AMOUNT });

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
        messageSecret: bobSecret,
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
      const depositSecret = Fr.random();
      const deposit = await portal.deposit(bob, DEPOSIT_AMOUNT, depositSecret);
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
        messageSecret: depositSecret,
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
