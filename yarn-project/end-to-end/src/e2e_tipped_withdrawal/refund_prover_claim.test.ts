import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';

import { jest } from '@jest/globals';

import { PortalFactory } from '../test_utils/portal/portal_factory.js';
import { buildProverClaimFor, claimProverTips } from '../test_utils/portal/prover_claims.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';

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
    rollupSetup = await RollupSetup.create({ mode: 'prover' });
    factory = new PortalFactory(rollupSetup);
    [alice] = rollupSetup.context.accounts;
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'refund prover claim succeeds for a withdrawal proven at an earlier checkpoint than the freeze checkpoint',
    async () => {
      const portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });

      // Start from a clean epoch boundary so the initiation lands early in a fresh 32-slot epoch, leaving
      // room to advance more checkpoints before the epoch ends.
      await rollupSetup.context.cheatCodes.rollup.advanceToNextEpoch();
      await rollupSetup.context.cheatCodes.rollup.markAsProven();

      logger.info('Alice deposits and withdraws');
      await portal.depositAndStore(alice, DEPOSIT_AMOUNT);

      const initiation = await portal.withdraw(alice, BOB_L1_RECIPIENT, DEPOSIT_AMOUNT, PROCESSOR_TIP, PROVER_TIP);
      const receipt = initiation.receipt;
      const initiationBlock = await rollupSetup.context.aztecNode.getBlock(receipt.blockNumber!);
      const initiationCheckpoint = initiationBlock!.checkpointNumber;

      // Add later checkpoints in the same epoch so the freeze snapshots strictly after the initiation.
      await rollupSetup.advanceL2Block(2);

      // Prove the epoch (covers the initiation and the later blocks) and freeze at the proven tip.
      await rollupSetup.waitForReceiptProven(receipt);
      const freezeArchiveRoot = await portal.freeze();

      // Precondition: the freeze checkpoint must sit strictly after the initiation's checkpoint in the same
      // epoch — it's what this test is for.
      const freezeCheckpoint = await portal.portal.getFreezeCheckpointNumber();
      const freezeEpoch = await portal.portal.getFreezeEpochNumber();
      const initiationEpoch = await rollupSetup.rollup.getEpochNumberForCheckpoint(initiationCheckpoint);
      expect(Number(freezeCheckpoint)).toBeGreaterThan(Number(initiationCheckpoint));
      expect(Number(freezeEpoch)).toBe(Number(initiationEpoch));

      logger.info('Building freeze-epoch prover claim for the earlier-checkpoint withdrawal');
      const { prover, claim } = await buildProverClaimFor(rollupSetup, portal, initiation, freezeArchiveRoot);
      const proverBalanceBefore = await portal.getPublicTokenBalance(prover);

      // The claim must carry the initiation's own checkpoint, not the freeze snapshot's.
      expect(Number(claim.checkpointNumber)).toBe(Number(initiationCheckpoint));

      await claimProverTips(rollupSetup, portal, prover, [claim]);

      expect((await portal.getPublicTokenBalance(prover)) - proverBalanceBefore).toBe(PROVER_TIP);
    },
    TIMEOUT,
  );
});
