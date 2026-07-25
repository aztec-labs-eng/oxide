// Generates a real Noir proof for the unprocessed-deposit refund circuit and calls the deployed
// `UnprocessedDepositRefundVerifier` directly, bypassing the OxidePortal.
//
// Run with `OXIDE_GENERATE_TEST_DATA=1` to also export the proof + public inputs for the Solidity tests:
//   OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/end-to-end test:e2e e2e_proof_validation
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { L1_TO_L2_MSG_SUBTREE_HEIGHT } from '@aztec/constants';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { retryUntil } from '@aztec/foundation/retry';

import { UnprocessedDepositRefundVerifierAbi } from '@oxide/l1-contracts';
import type { DepositResult } from '@oxide/oxide-client/l1_operations.js';
import { buildUnprocessedDepositRefundProof } from '@oxide/oxide-client/unprocessed_deposit.js';

import { jest } from '@jest/globals';
import type { Abi } from 'viem';

import type { Portal } from '../test_utils/portal.js';
import { PortalFactory } from '../test_utils/portal_factory.js';
import { maybeExportFixture, recipientPreimageAndTsk, verifyDirectly } from '../test_utils/proof_validation.js';
import { RollupSetup } from '../test_utils/rollup_setup.js';

// The pipelined sequencer runs real 12s slots, so setup + prove-wait + freeze blow the default hook budget.
const TIMEOUT = 1_200_000;

// A deposit's message lands in checkpoint `leafIndex / SUBTREE_SIZE + 1`.
const SUBTREE_SIZE = BigInt(1 << L1_TO_L2_MSG_SUBTREE_HEIGHT);

const UNPROCESSED_AMOUNT = 500n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('proof_validation unprocessed-deposit refund', () => {
  let rollupSetup: RollupSetup;
  let bob: AztecAddress;
  let portal: Portal;
  let depositHandle: DepositResult;
  let depositSecret: Fr;

  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  /** Produce unproven L2 blocks until the inbox subtree holding `depositLeafIndex` closes. */
  async function absorbInboxCheckpointFor(depositLeafIndex: bigint): Promise<void> {
    const depositCheckpoint = depositLeafIndex / SUBTREE_SIZE + 1n;
    await retryUntil(
      async () => {
        if ((await portal.getInboxInProgress()) > depositCheckpoint) {
          return true;
        }
        await rollupSetup.advanceL2Block();
        return false;
      },
      `inbox checkpoint ${depositCheckpoint} to close`,
      120,
      1,
    );
  }

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ numberOfAccounts: 2 });
    [, bob] = rollupSetup.context.accounts;
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: UNPROCESSED_AMOUNT });

    // Deposit after proving and absorb into the inbox subtree, but never prove it, so the message sits
    // outside the proven message tree at freeze time.
    logger.info('Establishing a proven baseline, then depositing without proving');
    await rollupSetup.advanceAndProveEpoch();
    depositSecret = Fr.random();
    depositHandle = await portal.deposit(bob, UNPROCESSED_AMOUNT, depositSecret);
    await absorbInboxCheckpointFor(depositHandle.event!.leafIndex);
    await portal.freeze();
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'UnprocessedDepositRefundVerifier accepts a real proof',
    async () => {
      const frozenArchive = await portal.getFrozenArchive();
      const { addressPreimage, masterTaggingSecretKey, masterNullifierHidingKey } = await recipientPreimageAndTsk(
        rollupSetup,
        bob,
      );

      const { proof, publicInputs } = await buildUnprocessedDepositRefundProof(portal.portal, {
        node: rollupSetup.context.aztecNode,
        signer: portal.signer,
        l2Token: portal.contract.address,
        frozenArchive,
        l1Recipient: BOB_L1_RECIPIENT,
        amount: UNPROCESSED_AMOUNT,
        processorTip: 0n,
        sharedSecretSalt: depositSecret,
        l2Recipient: bob,
        l2RecipientAddressPreimage: addressPreimage,
        l2RecipientMasterTaggingSecretKey: masterTaggingSecretKey,
        l2RecipientMasterNullifierHidingKey: masterNullifierHidingKey,
        messageLeafIndex: depositHandle.event!.leafIndex,
      });

      const verified = await verifyDirectly(
        rollupSetup,
        portal.unprocessedDepositRefundVerifierAddress,
        UnprocessedDepositRefundVerifierAbi as Abi,
        proof,
        publicInputs,
      );
      expect(verified).toBe(true);

      maybeExportFixture(logger, 'unprocessed_deposit_refund', proof, publicInputs);
    },
    TIMEOUT,
  );
});
