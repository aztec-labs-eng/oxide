import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import { buildRefundProverClaim } from '@oxide/oxide-client/atlatl/index.js';

import { jest } from '@jest/globals';

import { PortalFactory } from '../test_utils/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;
const PROCESSOR_TIP = 30n;
const PROVER_TIP = 70n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('Refund prover claim', () => {
  let rollupSetup: RollupSetup;
  let factory: PortalFactory;
  let alice: AztecAddress;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    factory = new PortalFactory(rollupSetup);
    [alice] = rollupSetup.context.accounts;
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'refund prover claim succeeds for a withdrawal proven at an earlier checkpoint than the freeze checkpoint',
    async () => {
      const portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });
      // Must precede proving: first-prover capture happens inside the proof-submission tx.
      await rollupSetup.routeProofsThroughSubmitter(portal.pool.address);

      // Start from a clean epoch boundary so the burn lands early in a fresh 32-slot epoch, leaving
      // room to advance more checkpoints before the epoch ends.
      await rollupSetup.context.cheatCodes.rollup.advanceToNextEpoch();
      await rollupSetup.context.cheatCodes.rollup.markAsProven();

      logger.info('Alice deposits and withdraws');
      const sharedSecretSalt = Fr.random();
      const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt);
      await rollupSetup.makeInboxMessageConsumable(event!.messageKey);
      await portal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt, event!.leafIndex);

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

      const proverPool = await rollupSetup.poolAsProver(portal.pool, prover);
      await proverPool.processProverClaims(
        portal.portal.address,
        portal.withdrawalSubsidyManagerAddress,
        [proverClaim],
        { perOp: 0n, batch: 0n },
        { waitForReceipt: true },
      );

      expect((await portal.getPublicTokenBalance(prover)) - proverBalanceBefore).toBe(PROVER_TIP);
    },
    TIMEOUT,
  );
});
