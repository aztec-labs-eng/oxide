// Test-side helpers that compose the `Bridge` API with bookkeeping the harness has to maintain
// (resolving per-account secrets when nullifying notes, building the escape-door spend witness).
// These don't belong on `Bridge` itself because they need data the bridge has no way of knowing —
// `SpendMetadata` requires `(secret, salt, signingKey)` for an account that lives in the test
// fixture (`initialFundedAccounts`).
import type { InitialAccountData } from '@aztec/accounts/testing';
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import { computeAppNullifierHidingKey } from '@aztec/aztec.js/keys';
import type { AztecNode } from '@aztec/aztec.js/node';
import { ARCHIVE_HEIGHT, DomainSeparator } from '@aztec/constants';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { poseidon2HashWithSeparator } from '@aztec/foundation/crypto/poseidon';
import { EthAddress } from '@aztec/foundation/eth-address';
import type { Tuple } from '@aztec/foundation/serialize';
import { BlockHash } from '@aztec/stdlib/block';
import { siloNullifier } from '@aztec/stdlib/hash';
import { NullifierMembershipWitness } from '@aztec/stdlib/trees';

import { EscapeDoorInputNote, generateEscapeDoorProof } from '@oxide/escape-door-proof/index.js';
import { FORCED_EXIT_NULLIFIER_COUNT } from '@oxide/escape-door-proof/types.js';
import type { ResolvedArchive } from '@oxide/oxide-client/archive_resolution.js';
import { buildSeedCapsule } from '@oxide/oxide-client/capsules.js';
import { buildSpendMetadata } from '@oxide/oxide-client/spend_metadata.js';
import {
  type NullificationEffectData,
  buildTokenOperation,
  collectTokenEffects,
} from '@oxide/oxide-client/token_operations_collector.js';
import { TeeSigner } from '@oxide/tee/signer.js';
import type { ForcedExitFinalizationOutput, SpendValidationData } from '@oxide/tee/types.js';

import type { Bridge, SpendMetadataResolver } from './bridge.js';

/**
 * Build the `(nullified) => SpendMetadata` callback the bridge ops + helpers expect. Looks the
 * note's owner up in `initialFundedAccounts` and delegates to oxide-client's `buildSpendMetadata`
 * with the nullification effect's `creationTxHash`. Bound to a fixed account list so tests just
 * pass the resolver around without re-doing the lookup boilerplate per call site.
 */
export function makeSpendMetadataResolver(initialFundedAccounts: InitialAccountData[]): SpendMetadataResolver {
  return async nullified => {
    const entry = initialFundedAccounts.find(a => a.address.equals(nullified.owner));
    if (!entry) {
      throw new Error(`No initialFundedAccounts entry for owner ${nullified.owner}`);
    }
    return buildSpendMetadata({
      secret: entry.secret,
      salt: entry.salt,
      signingKey: entry.signingKey,
      creationTxHash: nullified.creationTxHash,
    });
  };
}

/**
 * Enumerate `owner`'s currently spendable notes on `bridge.contract`. Drives a `withdraw` simulation
 * for the owner's full private balance — this forces the contract's `_subtract_balance` to walk every
 * owned note with no change — and returns the nullified-note effects collected from the simulation,
 * one entry per note in contract-walk order. Each entry carries `amount`, `randomness`,
 * `creationTxHash`, etc.
 *
 * No public Wallet/PXE API exposes spendable notes in this shape (the PXE's internal `getNotes`
 * returns `NoteDao`, not `NullificationEffectData`, and isn't part of the wallet contract), so we
 * route through the contract simulation.
 *
 * Used by tests that need per-note granularity — e.g. to confirm a specific note's metadata, or to
 * drive a forced-exit replay for a known subset of an owner's notes.
 */
export async function getSpendableNotes(bridge: Bridge, owner: AztecAddress): Promise<NullificationEffectData[]> {
  const balance = await bridge.getPrivateBalance(owner);
  if (balance === 0n) {
    return [];
  }

  // Withdraw the full balance so the contract spends every note with no change. The L1 recipient is
  // a sentinel — we never `.send` the simulation, so its value never reaches L1. No `reset_note_index`
  // here: with `amount == balance` the contract's `change > 0` branch never fires, so
  // `AssertedNote::create` isn't called and the randomness-seed capsule isn't even read.
  const seedCapsule = buildSeedCapsule(bridge.contract.address);
  const simulation = await bridge.contract.methods
    .withdraw(owner, EthAddress.ZERO, balance)
    .with({ capsules: [seedCapsule] })
    .simulate({ from: owner });

  return collectTokenEffects(bridge.contract.address, simulation.offchainEffects).nullifiedNotes;
}

async function computeNoteNullifier(
  provenNoteHash: Fr,
  contractAddress: AztecAddress,
  masterNullifierSecretKey: GrumpkinScalar,
): Promise<Fr> {
  const appNullifierHidingKey = await computeAppNullifierHidingKey(masterNullifierSecretKey, contractAddress);
  const innerNullifier = await poseidon2HashWithSeparator(
    [provenNoteHash, appNullifierHidingKey],
    DomainSeparator.NOTE_NULLIFIER,
  );
  return await siloNullifier(contractAddress, innerNullifier);
}

async function buildEscapeDoorInputNotes(
  aztecNode: AztecNode,
  inputNotes: NullificationEffectData[],
  inputNotesSpendMetadata: SpendValidationData[],
  lowNullifierMembershipWitnesses: NullifierMembershipWitness[],
  anchorBlockHash: BlockHash,
): Promise<Tuple<EscapeDoorInputNote, typeof FORCED_EXIT_NULLIFIER_COUNT>> {
  const active = await Promise.all(
    inputNotes.map(async (n, i) => {
      const noteMembershipWitness = await aztecNode.getNoteHashMembershipWitness(anchorBlockHash, n.provenNoteHash);
      if (!noteMembershipWitness) {
        throw new Error(`Missing note hash membership witness for ${n.provenNoteHash} at block ${anchorBlockHash}`);
      }

      const spend = inputNotesSpendMetadata[i];
      const nmw = lowNullifierMembershipWitnesses[i];
      return new EscapeDoorInputNote(
        n.amount.toBigInt(),
        n.randomness,
        n.metadataMaybeNoteNonce,
        noteMembershipWitness,
        nmw.leafPreimage,
        nmw.withoutPreimage(),
        spend.ownerAddressPreimage,
        spend.masterNullifierSecretKey,
      );
    }),
  );

  // Reuse a single padding instance for every empty slot — the circuit ignores them since `amount === 0n`.
  const padding = await EscapeDoorInputNote.padding();
  const padded = [...active, ...Array(FORCED_EXIT_NULLIFIER_COUNT - active.length).fill(padding)];
  return padded as Tuple<EscapeDoorInputNote, typeof FORCED_EXIT_NULLIFIER_COUNT>;
}

/**
 * Build the TEE-signed `finalization` and the real escape-door Noir proof for `owner`'s notes against
 * `archive` (the archive the L1 portal will check the proof against). Decoupled from `bridge.freeze` so
 * the same proof can be built either pre-freeze (used to demonstrate the L1 "not frozen" rejection) or
 * post-freeze (the happy-path withdrawal). Internally enumerates the spendable notes (or accepts a
 * caller-chosen subset), fetches the anchor block-hash membership witness, signs the forced-exit
 * finalization with the bridge's TEE, and runs the noir prover. The proof's `amount` public input is
 * computed from the sum of the spent notes — there's no externally-supplied amount to keep in sync.
 *
 * @param bridge The bridge whose `signer` produces the finalization signature.
 * @param aztecNode L2 node used for membership-witness lookups.
 * @param owner L2 owner whose notes are being escaped (also the default for `getSpendableNotes`).
 * @param l1Recipient L1 recipient that will receive the underlying ERC20 once the escape lands.
 * @param archive Resolved archive the proof is built against — defaults to `bridge.getFrozenArchive()`.
 * @param resolveSpendMetadata Resolves per-note spend metadata; use `makeSpendMetadataResolver`.
 * @param notes Notes to escape; defaults to *all* of `owner`'s spendable notes via
 *  `getSpendableNotes`. Pass a subset to test partial / per-note replays.
 * @param signer TEE signer that produces the finalization signature; defaults to `bridge.signer`.
 *  Override only when intentionally exercising cross-bridge signing — e.g. asking another bridge's
 *  TEE to sign this bridge's notes — which the signer will reject during spend validation.
 */
export async function buildEscapeProofAndSign(
  bridge: Bridge,
  aztecNode: AztecNode,
  owner: AztecAddress,
  l1Recipient: EthAddress,
  {
    archive,
    resolveSpendMetadata = bridge.resolveSpendMetadata,
    notes,
    amount: expectedAmount,
    signer = bridge.signer,
  }: {
    archive?: ResolvedArchive;
    resolveSpendMetadata?: SpendMetadataResolver;
    notes?: NullificationEffectData[];
    /**
     * Optional sanity-check on the resolved spend amount: when set, asserts the sum of
     * `notes` (or, if `notes` is omitted, all of `owner`'s spendable notes) equals this value.
     * Catches the common test mistake of escaping a different total than expected before the
     * proof is generated (which would fail later inside the TEE signer with a less obvious
     * `Forced exit amount X does not match spent amount Y` message).
     */
    amount?: bigint;
    signer?: TeeSigner;
  } = {},
): Promise<{ proof: Buffer; finalization: ForcedExitFinalizationOutput }> {
  const logger = getLogger();

  const spentNotes = notes ?? (await getSpendableNotes(bridge, owner));
  if (spentNotes.some(n => n.amount.toBigInt() === 0n)) {
    throw new Error(`Cannot spend notes with amount 0`);
  }
  const amount = spentNotes.reduce((sum, n) => sum + n.amount.toBigInt(), 0n);
  if (expectedAmount !== undefined && expectedAmount !== amount) {
    throw new Error(`Expected escape amount ${expectedAmount}, but spent notes sum to ${amount}`);
  }

  const { root: archiveRoot, checkpointEndBlock, witnessReferenceBlock } = archive ?? (await bridge.getFrozenArchive());

  logger.info(
    `Building ${owner} escape-door spend witness against archive ${archiveRoot} (${spentNotes.length} notes, total ${amount})`,
  );

  const spendMetadata = await Promise.all(spentNotes.map(resolveSpendMetadata));
  const operation = await buildTokenOperation(
    aztecNode,
    checkpointEndBlock.header,
    { nullifiedNotes: spentNotes, createdNotes: [] },
    spendMetadata,
  );
  const operationAnchorBlockHash = await operation.anchorBlockHeader.hash();
  const contractAddress = bridge.contract.address;

  const noteNullifiers = await Promise.all(
    spentNotes.map(async (note, i) =>
      computeNoteNullifier(note.provenNoteHash, contractAddress, spendMetadata[i]!.masterNullifierSecretKey),
    ),
  );
  const lowNullifierMembershipWitnesses = await Promise.all(
    noteNullifiers.map(async nullifier => {
      try {
        const witness = await aztecNode.getLowNullifierMembershipWitness(operationAnchorBlockHash, nullifier);
        if (!witness) {
          throw new Error(`Missing low-nullifier witness for frozen note nullifier ${nullifier}`);
        }
        return witness;
      } catch (error) {
        throw new Error(`Could not compute low-nullifier witness for frozen note nullifier ${nullifier}: ${error}`);
      }
    }),
  );

  const archiveAnchorBlockHash = await witnessReferenceBlock.hash();
  const anchorBlockHashMembershipWitness = await aztecNode.getBlockHashMembershipWitness(
    archiveAnchorBlockHash,
    operationAnchorBlockHash,
  );
  if (!anchorBlockHashMembershipWitness) {
    throw new Error(`Operation anchor block ${operationAnchorBlockHash} is not in archive ${archiveRoot}`);
  }

  const finalization = await signer.signForcedExitFinalization({
    operation,
    archiveRoot,
    amount,
    recipient: l1Recipient,
    anchorBlockHashMembershipWitness,
    lowNullifierMembershipWitnesses,
  });

  const proofInputNotes = await buildEscapeDoorInputNotes(
    aztecNode,
    spentNotes,
    operation.spentNotes,
    lowNullifierMembershipWitnesses,
    operationAnchorBlockHash,
  );

  logger.info(`Generating real escape-door Noir proof for ${owner} (${operation.spentNotes.length} active notes)`);
  const proof = await generateEscapeDoorProof(
    {
      chainId: bridge.bridgeContext.l1ChainId,
      rollupVersion: bridge.bridgeContext.rollupVersion,
      contractAddress: bridge.contract.address,
      archiveRoot,
      amount,
      l1Recipient,
      blockHeader: operation.anchorBlockHeader,
      blockHeaderArchiveSiblingPath: anchorBlockHashMembershipWitness.siblingPath as Tuple<Fr, typeof ARCHIVE_HEIGHT>,
      notes: proofInputNotes,
    },
    { logger },
  );
  logger.info(`Generated escape-door proof (${proof.length} bytes)`);

  return { proof, finalization };
}
