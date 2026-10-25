// Generates a *real* Noir proof for each refund circuit against a frozen archive, then calls the
// deployed L1 refund verifier's `verify(bytes proof, bytes32[] publicInputs)` *directly* — bypassing
// the OxidePortal — and asserts it returns true.
//
// Run with `OXIDE_GENERATE_TEST_DATA=1` to additionally export each proof + its public inputs to
// `l1-contracts/test/fixtures/<circuit>_proof.json` for Solidity tests to consume:
//   OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/end-to-end test:e2e e2e_proof_validation
import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import type { Fr } from '@aztec-labs/aztec.js/fields';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';

import {
  FrozenDepositRefundVerifierAbi,
  FrozenNotesRefundVerifierAbi,
  UnprocessedDepositRefundVerifierAbi,
} from '@oxide/l1-contracts';
import { buildFrozenDepositRefundProof } from '@oxide/oxide-client/frozen_deposit.js';
import { buildFrozenNotesRefundProof } from '@oxide/oxide-client/frozen_notes.js';
import { signRefundDestination } from '@oxide/oxide-client/sign_refund_destination.js';
import { buildUnprocessedDepositRefundProof } from '@oxide/oxide-client/unprocessed_deposit.js';
import { getUserPayloadHash } from '@oxide/oxide-lib/content_hash.js';

import { jest } from '@jest/globals';
import type { Abi } from 'viem';

import { FrozenPortalFixture } from '../test_utils/portal/frozen_portal.js';
import { plainExecutorCall } from '../test_utils/portal/portal.js';
import { maybeExportFixture, verifyDirectly } from '../test_utils/portal/proof_validation.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';

// Freeze-flow budget: the portal setup, the prove-wait and the freeze need well over the default hook
// budget on CI runners.
const TIMEOUT = 1_200_000;

const L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

/** One refund circuit: how to prove the matching frozen-portal item, and the verifier that checks the proof. */
interface ProofRow {
  verifier: string;
  circuit: string;
  abi: Abi;
  verifierAddress: (fixture: FrozenPortalFixture) => EthAddress;
  prove: (rollupSetup: RollupSetup, fixture: FrozenPortalFixture) => Promise<{ proof: Buffer; publicInputs: Fr[] }>;
}

/** The fields that every refund proof builder takes from the portal. */
function proofContext(rollupSetup: RollupSetup, fixture: FrozenPortalFixture) {
  const { portal } = fixture;
  return {
    chain: rollupSetup.context.aztecNode,
    signer: portal.signer,
    executor: portal.plainWithdrawalExecutor.address,
    userPayloadHash: getUserPayloadHash(plainExecutorCall(portal, L1_RECIPIENT).userPayload),
  };
}

const ROWS: ProofRow[] = [
  {
    verifier: 'FrozenNotesRefundVerifier',
    circuit: 'frozen_notes_refund',
    abi: FrozenNotesRefundVerifierAbi as Abi,
    verifierAddress: fixture => fixture.portal.frozenNotesRefundVerifierAddress,
    prove: async (rollupSetup, fixture) => {
      const { portal, noteOwner } = fixture;
      const notes = await portal.refundableFrozenNotes(noteOwner);
      expect(notes.length).toBeGreaterThan(0);
      const context = proofContext(rollupSetup, fixture);
      const owner = rollupSetup.passkeyAccount(noteOwner);
      return await buildFrozenNotesRefundProof(portal.portal, {
        ...context,
        archive: await portal.getFrozenArchive(),
        notes,
        resolveSpendMetadata: portal.resolveSpendMetadata,
        owner,
        refundDestinationSignature: await signRefundDestination({
          signer: owner.signer,
          executor: context.executor,
          userPayloadHash: context.userPayloadHash,
        }),
      });
    },
  },
  {
    verifier: 'FrozenDepositRefundVerifier',
    circuit: 'frozen_deposit_refund',
    abi: FrozenDepositRefundVerifierAbi as Abi,
    verifierAddress: fixture => fixture.portal.frozenDepositRefundVerifierAddress,
    prove: async (rollupSetup, fixture) => {
      const { amount, sharedSecretSalt, recipient, messageKey, messageLeafIndex } = fixture.frozenDeposit;
      const context = proofContext(rollupSetup, fixture);
      const refundRecipient = await rollupSetup.refundRecipient(recipient);
      return await buildFrozenDepositRefundProof(fixture.portal.portal, {
        ...context,
        archive: await fixture.portal.getFrozenArchive(),
        amount,
        sharedSecretSalt,
        ...refundRecipient,
        messageKey,
        messageLeafIndex,
        refundDestinationSignature: await signRefundDestination({
          signer: refundRecipient.l2Recipient.signer,
          executor: context.executor,
          userPayloadHash: context.userPayloadHash,
        }),
      });
    },
  },
  {
    verifier: 'UnprocessedDepositRefundVerifier',
    circuit: 'unprocessed_deposit_refund',
    abi: UnprocessedDepositRefundVerifierAbi as Abi,
    verifierAddress: fixture => fixture.portal.unprocessedDepositRefundVerifierAddress,
    prove: async (rollupSetup, fixture) => {
      const { amount, sharedSecretSalt, recipient, messageLeafIndex } = fixture.unprocessedDeposit;
      const context = proofContext(rollupSetup, fixture);
      const refundRecipient = await rollupSetup.refundRecipient(recipient);
      return await buildUnprocessedDepositRefundProof(fixture.portal.portal, {
        ...context,
        frozenArchive: await fixture.portal.getFrozenArchive(),
        amount,
        sharedSecretSalt,
        ...refundRecipient,
        messageLeafIndex,
        refundDestinationSignature: await signRefundDestination({
          signer: refundRecipient.l2Recipient.signer,
          executor: context.executor,
          userPayloadHash: context.userPayloadHash,
        }),
      });
    },
  },
];

describe('proof_validation refund proofs', () => {
  let rollupSetup: RollupSetup;
  let fixture: FrozenPortalFixture;

  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ accounts: { amount: 4 } });
    fixture = await FrozenPortalFixture.create(rollupSetup, {
      amounts: { frozenNote: 1000n, frozenDeposit: 700n, unprocessedDeposit: 500n },
    });
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it.each(ROWS)(
    '$verifier accepts a real proof',
    async ({ circuit, abi, verifierAddress, prove }) => {
      const { proof, publicInputs } = await prove(rollupSetup, fixture);

      const verified = await verifyDirectly(rollupSetup, verifierAddress(fixture), abi, proof, publicInputs);
      expect(verified).toBe(true);

      maybeExportFixture(logger, circuit, proof, publicInputs);
    },
    TIMEOUT,
  );
});
