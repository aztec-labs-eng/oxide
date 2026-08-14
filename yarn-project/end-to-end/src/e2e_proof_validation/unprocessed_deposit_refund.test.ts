// Generates a *real* Noir proof for the unprocessed-deposit refund circuit against a frozen archive,
// then calls the deployed L1 `UnprocessedDepositRefundVerifier.verify(bytes proof, bytes32[] publicInputs)`
// *directly* — bypassing the OxidePortal — and asserts it returns true.
//
// Run with `OXIDE_GENERATE_TEST_DATA=1` to additionally export the proof + public inputs to
// `l1-contracts/test/fixtures/unprocessed_deposit_refund_proof.json` for Solidity tests to consume:
//   OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/end-to-end test:e2e e2e_proof_validation
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { retryUntil } from '@aztec/foundation/retry';

import { UnprocessedDepositRefundVerifierAbi } from '@oxide/l1-contracts';
import type { DepositResult } from '@oxide/oxide-client/l1_operations.js';
import { buildUnprocessedDepositRefundProof } from '@oxide/oxide-client/unprocessed_deposit.js';

import { jest } from '@jest/globals';
import type { Abi } from 'viem';

import type { Portal } from '../test_utils/portal.js';
import { PortalFactory } from '../test_utils/portal_factory.js';
import { maybeExportFixture, recipientPreimageAndFbsk, verifyDirectly } from '../test_utils/proof_validation.js';
import { RollupSetup } from '../test_utils/rollup_setup.js';

// Freeze-flow budget: the pipelined sequencer runs real 12s slots, so the portal setup + prove-wait
// + freeze need well over the default hook budget on CI runners.
const TIMEOUT = 1_200_000;

// Inbox subtree width; a deposit's message lands in checkpoint `leafIndex / SUBTREE_SIZE + 1`.
const SUBTREE_SIZE = 1024n;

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

  /** Produce unproven L2 blocks until the inbox subtree holding `depositLeafIndex` closes — so the
   *  message is absorbed into the inbox but stays out of the proven message tree (the unprocessed case). */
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

    // Deposit AFTER proving, absorb into the inbox subtree, but never prove it — so the message is
    // out of the proven message tree at freeze time (the unprocessed escape).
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
      const { addressPreimage, masterFallbackSecretKey, masterNullifierHidingKey } = await recipientPreimageAndFbsk(
        rollupSetup,
        bob,
      );

      const { proof, publicInputs } = await buildUnprocessedDepositRefundProof(portal.portal, {
        chain: rollupSetup.context.aztecNode,
        signer: portal.signer,
        l2Token: portal.contract.address,
        frozenArchive,
        l1Recipient: BOB_L1_RECIPIENT,
        amount: UNPROCESSED_AMOUNT,
        processorTip: 0n,
        sharedSecretSalt: depositSecret,
        l2Recipient: bob,
        l2RecipientAddressPreimage: addressPreimage,
        l2RecipientMasterFallbackSecretKey: masterFallbackSecretKey,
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
