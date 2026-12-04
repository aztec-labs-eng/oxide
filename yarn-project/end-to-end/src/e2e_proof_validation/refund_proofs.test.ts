// Generates a *real* Noir proof for each refund circuit against a frozen archive, then calls the
// deployed L1 refund verifier's `verify(bytes proof, bytes32[] publicInputs)` *directly* — bypassing
// the OxidePortal — and asserts it returns true.
//
// Run with `OXIDE_GENERATE_TEST_DATA=1` to additionally export each proof + its public inputs to
// `l1-contracts/test/fixtures/<fixture>_proof.json` for Solidity tests to consume. Only this export also proves a
// full batch for the frozen notes and frozen deposits circuits, so that every nullifier slot of the public inputs
// holds a real nullifier. The full batches add many L2 txs and proofs, and one real proof of each kind is sufficient
// for CI:
//   OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/end-to-end test:e2e e2e_proof_validation
import { type AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import type { Fr } from '@aztec-labs/aztec.js/fields';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';

import {
  FrozenDepositsRefundVerifierAbi,
  FrozenNotesRefundVerifierAbi,
  UnprocessedDepositRefundVerifierAbi,
} from '@oxide/l1-contracts';
import { buildFrozenDepositsRefundProof } from '@oxide/oxide-client/frozen_deposits.js';
import { buildFrozenNotesRefundProof } from '@oxide/oxide-client/frozen_notes.js';
import { signMigration } from '@oxide/oxide-client/sign_migration.js';
import { buildUnprocessedDepositRefundProof } from '@oxide/oxide-client/unprocessed_deposit.js';
import { getUserPayloadHash } from '@oxide/oxide-lib/content_hash.js';
import { MAX_FROZEN_DEPOSITS_PER_REFUND, MAX_FROZEN_NOTES_PER_REFUND } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { jest } from '@jest/globals';
import type { Abi } from 'viem';

import { FrozenPortalFixture, type FullBatches } from '../test_utils/portal/frozen_portal.js';
import type { DepositHandle } from '../test_utils/portal/portal.js';
import { isGeneratingTestData, maybeExportFixture, verifyDirectly } from '../test_utils/portal/proof_validation.js';
import { selfExecutorCall } from '../test_utils/portal/self_executor.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';

// Freeze-flow budget: the portal setup, the prove-wait and the freeze need well over the default hook
// budget on CI runners.
const TIMEOUT = 1_200_000;

const GENERATE_TEST_DATA = isGeneratingTestData();

const L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

/** One refund proof: how to prove the matching frozen-portal items, and the verifier that checks the proof. */
interface ProofRow {
  verifier: string;
  /** What the proof refunds. */
  items: string;
  /** The name of the exported fixture file, without the `_proof.json` suffix. */
  fixture: string;
  /** Run only when the run exports the fixtures. */
  exportOnly?: boolean;
  abi: Abi;
  verifierAddress: (fixture: FrozenPortalFixture) => EthAddress;
  prove: (rollupSetup: RollupSetup, fixture: FrozenPortalFixture) => Promise<{ proof: Buffer; publicInputs: Fr[] }>;
}

/** The fields that every refund proof builder takes from the portal. */
function proofContext(rollupSetup: RollupSetup, fixture: FrozenPortalFixture) {
  const { executor, userPayload } = selfExecutorCall(L1_RECIPIENT);
  return {
    chain: rollupSetup.context.aztecNode,
    signer: fixture.portal.signer,
    executor,
    userPayloadHash: getUserPayloadHash(userPayload),
  };
}

/** Proves a refund of every refundable frozen note of `noteOwner`, which must hold `noteCount` notes. */
async function proveFrozenNotes(
  rollupSetup: RollupSetup,
  fixture: FrozenPortalFixture,
  noteOwner: AztecAddress,
  noteCount: number,
): Promise<{ proof: Buffer; publicInputs: Fr[] }> {
  const { portal } = fixture;
  const notes = await portal.refundableFrozenNotes(noteOwner);
  expect(notes).toHaveLength(noteCount);
  const context = proofContext(rollupSetup, fixture);
  const owner = rollupSetup.passkeyAccount(noteOwner);
  return await buildFrozenNotesRefundProof(portal.portal, {
    ...context,
    archive: await portal.getFrozenArchive(),
    notes,
    resolveSpendMetadata: portal.resolveSpendMetadata,
    owner,
    migrationSignature: await signMigration({
      signer: owner.signer,
      executor: context.executor,
      userPayloadHash: context.userPayloadHash,
    }),
  });
}

/** Proves a refund of `deposits`, which all go to the same recipient. */
async function proveFrozenDeposits(
  rollupSetup: RollupSetup,
  fixture: FrozenPortalFixture,
  deposits: DepositHandle[],
): Promise<{ proof: Buffer; publicInputs: Fr[] }> {
  const context = proofContext(rollupSetup, fixture);
  const refundRecipient = await rollupSetup.refundRecipient(deposits[0]!.recipient);
  return await buildFrozenDepositsRefundProof(fixture.portal.portal, {
    ...context,
    archive: await fixture.portal.getFrozenArchive(),
    ...refundRecipient,
    deposits: deposits.map(({ amount, sharedSecretSalt, messageKey, messageLeafIndex }) => ({
      amount,
      sharedSecretSalt,
      messageKey,
      messageLeafIndex,
    })),
    migrationSignature: await signMigration({
      signer: refundRecipient.l2Recipient.signer,
      executor: context.executor,
      userPayloadHash: context.userPayloadHash,
    }),
  });
}

function fullBatchesOf(fixture: FrozenPortalFixture): FullBatches {
  if (!fixture.fullBatches) {
    throw new Error('The frozen portal fixture has no full batches');
  }
  return fixture.fullBatches;
}

/** Asserts that each of the last `count` public inputs is a nullifier, that is, not 0. */
function expectNullifiers(publicInputs: Fr[], count: number): void {
  const nullifiers = publicInputs.slice(-count);
  expect(nullifiers).toHaveLength(count);
  expect(nullifiers.filter(nullifier => nullifier.isZero())).toHaveLength(0);
}

const ROWS: ProofRow[] = [
  {
    verifier: 'FrozenNotesRefundVerifier',
    items: 'one note',
    fixture: 'frozen_notes_refund',
    abi: FrozenNotesRefundVerifierAbi as Abi,
    verifierAddress: fixture => fixture.portal.frozenNotesRefundVerifierAddress,
    prove: (rollupSetup, fixture) => proveFrozenNotes(rollupSetup, fixture, fixture.noteOwner, 1),
  },
  {
    verifier: 'FrozenNotesRefundVerifier',
    items: `a full batch of ${MAX_FROZEN_NOTES_PER_REFUND} notes`,
    fixture: 'frozen_notes_refund_full_batch',
    exportOnly: true,
    abi: FrozenNotesRefundVerifierAbi as Abi,
    verifierAddress: fixture => fixture.portal.frozenNotesRefundVerifierAddress,
    prove: async (rollupSetup, fixture) => {
      const { noteOwner } = fullBatchesOf(fixture);
      const proven = await proveFrozenNotes(rollupSetup, fixture, noteOwner, MAX_FROZEN_NOTES_PER_REFUND);
      expectNullifiers(proven.publicInputs, MAX_FROZEN_NOTES_PER_REFUND);
      return proven;
    },
  },
  {
    verifier: 'FrozenDepositsRefundVerifier',
    items: 'one deposit',
    fixture: 'frozen_deposits_refund',
    abi: FrozenDepositsRefundVerifierAbi as Abi,
    verifierAddress: fixture => fixture.portal.frozenDepositsRefundVerifierAddress,
    prove: (rollupSetup, fixture) => proveFrozenDeposits(rollupSetup, fixture, [fixture.frozenDeposit]),
  },
  {
    verifier: 'FrozenDepositsRefundVerifier',
    items: `a full batch of ${MAX_FROZEN_DEPOSITS_PER_REFUND} deposits`,
    fixture: 'frozen_deposits_refund_full_batch',
    exportOnly: true,
    abi: FrozenDepositsRefundVerifierAbi as Abi,
    verifierAddress: fixture => fixture.portal.frozenDepositsRefundVerifierAddress,
    prove: async (rollupSetup, fixture) => {
      const { deposits } = fullBatchesOf(fixture);
      expect(deposits).toHaveLength(MAX_FROZEN_DEPOSITS_PER_REFUND);
      const proven = await proveFrozenDeposits(rollupSetup, fixture, deposits);
      expectNullifiers(proven.publicInputs, MAX_FROZEN_DEPOSITS_PER_REFUND);
      return proven;
    },
  },
  {
    verifier: 'UnprocessedDepositRefundVerifier',
    items: 'one deposit',
    fixture: 'unprocessed_deposit_refund',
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
        migrationSignature: await signMigration({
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
    rollupSetup = await RollupSetup.create({ accounts: { amount: GENERATE_TEST_DATA ? 5 : 4 } });
    fixture = await FrozenPortalFixture.create(rollupSetup, {
      amounts: { frozenNote: 1000n, frozenDeposit: 700n, unprocessedDeposit: 500n },
      fullBatchAmounts: GENERATE_TEST_DATA ? { firstNote: 100n, firstDeposit: 10n } : undefined,
    });
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it.each(ROWS.filter(row => GENERATE_TEST_DATA || !row.exportOnly))(
    '$verifier accepts a real proof of $items',
    async ({ fixture: fixtureName, abi, verifierAddress, prove }) => {
      const { proof, publicInputs } = await prove(rollupSetup, fixture);

      const verified = await verifyDirectly(rollupSetup, verifierAddress(fixture), abi, proof, publicInputs);
      expect(verified).toBe(true);

      maybeExportFixture(logger, fixtureName, proof, publicInputs);
    },
    TIMEOUT,
  );
});
