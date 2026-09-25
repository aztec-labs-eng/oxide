// Generates a *real* Noir proof for the frozen-notes refund circuit against a frozen archive, then
// calls the deployed L1 `FrozenNotesRefundVerifier.verify(bytes proof, bytes32[] publicInputs)`
// *directly* — bypassing the OxidePortal — and asserts it returns true.
//
// Run with `OXIDE_GENERATE_TEST_DATA=1` to additionally export the proof + public inputs to
// `l1-contracts/test/fixtures/frozen_notes_refund_proof.json` for Solidity tests to consume:
//   OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/end-to-end test:e2e e2e_proof_validation
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import { FrozenNotesRefundVerifierAbi } from '@oxide/l1-contracts';
import { buildFrozenNotesRefundProof, getRefundableFrozenNotes } from '@oxide/oxide-client/frozen_notes.js';
import { getUserPayloadHash } from '@oxide/oxide-lib/content_hash.js';

import { jest } from '@jest/globals';
import type { Abi } from 'viem';

import { type Portal, plainExecutorCall } from '../test_utils/portal/portal.js';
import { PortalFactory } from '../test_utils/portal/portal_factory.js';
import { maybeExportFixture, verifyDirectly } from '../test_utils/portal/proof_validation.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';

// Freeze-flow budget: the pipelined sequencer runs real 12s slots, so the portal setup + prove-wait
// + freeze need well over the default hook budget on CI runners.
const TIMEOUT = 1_200_000;

const NOTES_AMOUNT = 1000n;

const ALICE_L1_RECIPIENT = EthAddress.fromString(`0x${'a11ce'.padStart(40, '0')}`);

describe('proof_validation frozen-notes refund', () => {
  let rollupSetup: RollupSetup;
  let alice: AztecAddress;
  let bob: AztecAddress;
  let portal: Portal;

  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ numberOfAccounts: 2 });
    [alice, bob] = rollupSetup.context.accounts;
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: NOTES_AMOUNT });

    // Give Alice a spendable note: deposit to Bob, materialize it, then transfer to Alice.
    const notesSecret = Fr.random();
    const notesDeposit = await portal.deposit(bob, NOTES_AMOUNT, notesSecret);
    await rollupSetup.makeInboxMessageConsumable(notesDeposit.event!.messageKey);

    logger.info('Materializing + transferring the note to Alice');
    await portal.storeDeposit(bob, NOTES_AMOUNT, notesSecret, notesDeposit.event!.leafIndex);
    const transferReceipt = await portal.transfer(bob, alice, NOTES_AMOUNT);

    // The freeze must capture a proven archive that includes the transfer, so Alice's note is in it.
    logger.info('Waiting for the transfer to be proven, then freezing');
    await rollupSetup.waitForReceiptProven(transferReceipt);
    await portal.freeze();
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'FrozenNotesRefundVerifier accepts a real proof',
    async () => {
      const archive = await portal.getFrozenArchive();
      const notes = await getRefundableFrozenNotes(
        portal.portal,
        portal.contract,
        rollupSetup.context.aztecNode,
        alice,
        portal.resolveSpendMetadata,
      );
      expect(notes.length).toBeGreaterThan(0);

      const { proof, publicInputs } = await buildFrozenNotesRefundProof(portal.portal, {
        chain: rollupSetup.context.aztecNode,
        signer: portal.signer,
        l2Token: portal.contract.address,
        archive,
        executor: portal.plainWithdrawalExecutorAddress,
        userPayloadHash: getUserPayloadHash(plainExecutorCall(portal, ALICE_L1_RECIPIENT).userPayload),
        notes,
        resolveSpendMetadata: portal.resolveSpendMetadata,
        owner: rollupSetup.passkeyAccount(alice),
      });

      const verified = await verifyDirectly(
        rollupSetup,
        portal.frozenNotesRefundVerifierAddress,
        FrozenNotesRefundVerifierAbi as Abi,
        proof,
        publicInputs,
      );
      expect(verified).toBe(true);

      maybeExportFixture(logger, 'frozen_notes_refund', proof, publicInputs);
    },
    TIMEOUT,
  );
});
