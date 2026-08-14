// Generates a *real* Noir proof for the frozen-deposit refund circuit against a frozen archive, then
// calls the deployed L1 `FrozenDepositRefundVerifier.verify(bytes proof, bytes32[] publicInputs)`
// *directly* — bypassing the OxidePortal — and asserts it returns true.
//
// Run with `OXIDE_GENERATE_TEST_DATA=1` to additionally export the proof + public inputs to
// `l1-contracts/test/fixtures/frozen_deposit_refund_proof.json` for Solidity tests to consume:
//   OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/end-to-end test:e2e e2e_proof_validation
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import { FrozenDepositRefundVerifierAbi } from '@oxide/l1-contracts';
import { buildFrozenDepositRefundProof } from '@oxide/oxide-client/frozen_deposit.js';
import type { DepositResult } from '@oxide/oxide-client/l1_operations.js';

import { jest } from '@jest/globals';
import type { Abi } from 'viem';

import type { Portal } from '../test_utils/portal.js';
import { PortalFactory } from '../test_utils/portal_factory.js';
import { maybeExportFixture, recipientPreimageAndFbsk, verifyDirectly } from '../test_utils/proof_validation.js';
import { RollupSetup } from '../test_utils/rollup_setup.js';

// Freeze-flow budget: the pipelined sequencer runs real 12s slots, so the portal setup + prove-wait
// + freeze need well over the default hook budget on CI runners.
const TIMEOUT = 1_200_000;

const DEPOSIT_AMOUNT = 700n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('proof_validation frozen-deposit refund', () => {
  let rollupSetup: RollupSetup;
  let bob: AztecAddress;
  let portal: Portal;
  let depositHandle: DepositResult;
  let depositSecret: Fr;

  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ numberOfAccounts: 2 });
    [, bob] = rollupSetup.context.accounts;
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT });

    // An unspent deposit for Bob (no store/transfer). The circuit needs its message in the proven
    // message tree with Bob's deposit-message nullifier absent, so prove past the message before freezing.
    depositSecret = Fr.random();
    depositHandle = await portal.deposit(bob, DEPOSIT_AMOUNT, depositSecret);
    await rollupSetup.makeInboxMessageConsumable(depositHandle.event!.messageKey);

    logger.info('Proving past the deposit message, then freezing');
    await rollupSetup.advanceAndProveEpoch();
    await portal.freeze();
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'FrozenDepositRefundVerifier accepts a real proof',
    async () => {
      const archive = await portal.getFrozenArchive();
      const { addressPreimage, masterFallbackSecretKey, masterNullifierHidingKey } = await recipientPreimageAndFbsk(
        rollupSetup,
        bob,
      );

      const { proof, publicInputs } = await buildFrozenDepositRefundProof(portal.portal, {
        chain: rollupSetup.context.aztecNode,
        signer: portal.signer,
        l2Token: portal.contract.address,
        archive,
        l1Recipient: BOB_L1_RECIPIENT,
        amount: DEPOSIT_AMOUNT,
        processorTip: 0n,
        sharedSecretSalt: depositSecret,
        l2Recipient: bob,
        l2RecipientAddressPreimage: addressPreimage,
        l2RecipientMasterFallbackSecretKey: masterFallbackSecretKey,
        l2RecipientMasterNullifierHidingKey: masterNullifierHidingKey,
        messageKey: depositHandle.event!.messageKey,
        messageLeafIndex: depositHandle.event!.leafIndex,
      });

      const verified = await verifyDirectly(
        rollupSetup,
        portal.frozenDepositRefundVerifierAddress,
        FrozenDepositRefundVerifierAbi as Abi,
        proof,
        publicInputs,
      );
      expect(verified).toBe(true);

      maybeExportFixture(logger, 'frozen_deposit_refund', proof, publicInputs);
    },
    TIMEOUT,
  );
});
