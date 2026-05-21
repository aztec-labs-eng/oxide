// Frozen-notes forced-exit client helpers: enumerate an owner's frozen-notes escape candidate
// notes, build the TEE-signed finalisation + real Noir escape-door proof for those notes, and
// check whether a given frozen note has already been withdrawn on L1. This is the L2-note flavor
// of the forced-exit umbrella; the frozen-message flavor (escape route for L1 deposits stuck
// before they could be claimed on L2) lives elsewhere.
// `l1Ops.withdrawFrozenNotes` uses `buildFrozenNotesEscapeDoorProof` internally; the build is also
// exported standalone so callers that need to inspect or replay the same artifacts across
// portal states (pre-freeze rejection, post-freeze submission, etc.) can split the build step
// from the submission step.
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { Contract } from '@aztec/aztec.js/contracts';
import type { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import { computeAppNullifierHidingKey } from '@aztec/aztec.js/keys';
import type { AztecNode } from '@aztec/aztec.js/node';
import { ARCHIVE_HEIGHT, DomainSeparator } from '@aztec/constants';
import { poseidon2HashWithSeparator } from '@aztec/foundation/crypto/poseidon';
import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import type { Tuple } from '@aztec/foundation/serialize';
import type { BlockHash } from '@aztec/stdlib/block';
import { siloNullifier } from '@aztec/stdlib/hash';
import type { NullifierMembershipWitness } from '@aztec/stdlib/trees';

import { FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT } from '@oxide/escape-door-proof/frozen_notes_escape_door/types.js';
import type { EscapeDoorSignature } from '@oxide/escape-door-proof/frozen_notes_escape_door/types.js';
import { EscapeDoorInputNote, generateFrozenNotesEscapeDoorProof } from '@oxide/escape-door-proof/index.js';
import type { TEEPortalContract } from '@oxide/l1-contracts';
import type {
  FrozenNotesEscapeDoorFinalizationOutput,
  SpendValidationData,
  TeeSigner,
} from '@oxide/oxide-lib/types.js';

import type { ArchiveRef } from './archive_ref.js';
import { buildSeedCapsule } from './capsules.js';
import { signEscapeDoorAuth } from './escape_door_signature.js';
import {
  type NullificationEffectData,
  type SpendMetadataResolver,
  buildTokenOperation,
  collectTokenEffects,
} from './token_operations_collector.js';

/**
 * Hard cap on how many notes a single frozen-notes (escape-door) proof can spend. Pick at most
 * this many from the candidates returned by {@link getFrozenNotesEscapeDoorCandidates} when calling
 * {@link buildFrozenNotesEscapeDoorProof} or `l1Ops.withdrawFrozenNotes`. Mirrors the underlying circuit
 * constant `FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT` (which is also the on-chain `TEEPortal.FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT`).
 */
export const MAX_FROZEN_NOTES_PER_ESCAPE_DOOR = FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT;

const logger = createLogger('oxide-client:frozen_notes');

/**
 * Enumerate the notes `owner` could potentially escape through `contract` via the frozen-notes
 * route: every note that hasn't been nullified on L2. Whether each note is *actually* withdrawable
 * on L1 is a separate question — a prior `withdrawFrozenNotes` records the per-note nullifier in
 * `$isForcedExitNullifierSpent` without nullifying the note on L2, so this enumeration will
 * still include such notes. Pair with {@link isFrozenNoteWithdrawn} to filter out the ones
 * already drained on L1.
 *
 * Drives a `withdraw` simulation for `owner`'s full private balance — forcing the contract's
 * `_subtract_balance` to walk every owned note with no change — and returns the resulting
 * nullification effects, one per note in contract-walk order. Each entry carries `amount`,
 * `randomness`, `creationTxHash`, etc.
 *
 * No public Wallet/PXE API exposes notes in this shape (the PXE's internal `getNotes` returns
 * `NoteDao`, not `NullificationEffectData`, and isn't part of the wallet contract), so we
 * route through the contract simulation.
 */
export async function getFrozenNotesEscapeDoorCandidates(
  contract: Contract,
  owner: AztecAddress,
): Promise<NullificationEffectData[]> {
  const balance: bigint = (await contract.methods.balance_of_private(owner).simulate({ from: owner })).result;
  if (balance === 0n) {
    return [];
  }

  // Withdraw the full balance so the contract spends every note with no change. The L1 recipient
  // is a sentinel — we never `.send` the simulation, so its value never reaches L1. No
  // `reset_note_index` here: with `amount == balance` the contract's `change > 0` branch never
  // fires, so `AssertedNote::create` isn't called and the randomness-seed capsule isn't read.
  const seedCapsule = buildSeedCapsule(contract.address);
  const simulation = await contract.methods
    .withdraw(owner, EthAddress.ZERO, balance)
    .with({ capsules: [seedCapsule] })
    .simulate({ from: owner });

  return collectTokenEffects(contract.address, simulation.offchainEffects).nullifiedNotes;
}

/**
 * Has `note` already been spent via `TEEPortal.withdrawFrozenNotes` on this portal? Resolves
 * the note's spend metadata (for the master nullifier key), computes the L1 nullifier the way
 * the contract recorded it, and reads `$isForcedExitNullifierSpent` (the shared umbrella map
 * also used by `withdrawFrozenMessage`). Use it to filter the output of
 * {@link getFrozenNotesEscapeDoorCandidates} down to notes that haven't been drained yet, or to confirm
 * that a prior `withdrawFrozenNotes` actually landed.
 */
export async function isFrozenNoteWithdrawn(
  portal: TEEPortalContract,
  args: {
    contract: AztecAddress;
    note: NullificationEffectData;
    resolveSpendMetadata: SpendMetadataResolver;
  },
): Promise<boolean> {
  const spendMeta = await args.resolveSpendMetadata(args.note);
  const nullifier = await computeNoteNullifier(
    args.note.provenNoteHash,
    args.contract,
    spendMeta.masterNullifierHidingKey,
  );
  return portal.isForcedExitNullifierSpent(nullifier);
}

/**
 * Build the TEE-signed `finalization` and the real Noir escape-door proof for `owner`'s
 * `notes` against `archive` (the archive the L1 portal will check the proof against). Pure
 * client-side — no L1 calls. Pair with `portal.withdrawFrozenNotes(...)` (or the wrapping
 * `l1Ops.withdrawFrozenNotes`) to submit.
 *
 * The proof's `amount` public input is the sum of the spent notes' amounts; pass
 * `expectedAmount` to sanity-check that sum matches what you intended.
 */
export async function buildFrozenNotesEscapeDoorProof(
  portal: TEEPortalContract,
  args: {
    node: AztecNode;
    signer: TeeSigner;
    /** Address of the L2 token contract. */
    contract: AztecAddress;
    archive: ArchiveRef;
    /** L2 account whose notes are being escaped. */
    owner: AztecAddress;
    l1Recipient: EthAddress;
    /** Notes to escape, in spend order. Enumerate via `getFrozenNotesEscapeDoorCandidates`. */
    notes: NullificationEffectData[];
    resolveSpendMetadata: SpendMetadataResolver;
  },
): Promise<{ proof: Buffer; finalization: FrozenNotesEscapeDoorFinalizationOutput }> {
  if (args.notes.some(n => n.amount.toBigInt() === 0n)) {
    throw new Error(`Cannot spend notes with amount 0`);
  }
  if (args.notes.length > MAX_FROZEN_NOTES_PER_ESCAPE_DOOR) {
    throw new Error(`Cannot withdraw more than ${MAX_FROZEN_NOTES_PER_ESCAPE_DOOR} notes in a single proof`);
  }

  const amount = args.notes.reduce((sum, n) => sum + n.amount.toBigInt(), 0n);

  const archiveRoot = args.archive.root;
  logger.info(
    `Building ${args.owner} escape-door spend witness against archive ${archiveRoot} (${args.notes.length} notes, total ${amount})`,
  );

  const spendMetadata = await Promise.all(args.notes.map(args.resolveSpendMetadata));
  const operation = await buildTokenOperation(
    args.node,
    args.contract,
    args.archive.checkpointEndBlock.header,
    { nullifiedNotes: args.notes, createdNotes: [], squashedTransientNotes: [] },
    spendMetadata,
  );
  const operationAnchorBlockHash = await operation.anchorBlockHeader.hash();

  const noteNullifiers = await Promise.all(
    args.notes.map((note, i) =>
      computeNoteNullifier(note.provenNoteHash, args.contract, spendMetadata[i]!.masterNullifierHidingKey),
    ),
  );
  const lowNullifierMembershipWitnesses = await Promise.all(
    noteNullifiers.map(async nullifier => {
      try {
        const witness = await args.node.getLowNullifierMembershipWitness(operationAnchorBlockHash, nullifier);
        if (!witness) {
          throw new Error(`Missing low-nullifier witness for frozen note nullifier ${nullifier}`);
        }
        return witness;
      } catch (error) {
        throw new Error(`Could not compute low-nullifier witness for frozen note nullifier ${nullifier}: ${error}`);
      }
    }),
  );

  const archiveAnchorBlockHash = await args.archive.witnessReferenceBlock.hash();
  const anchorBlockHashMembershipWitness = await args.node.getBlockHashMembershipWitness(
    archiveAnchorBlockHash,
    operationAnchorBlockHash,
  );
  if (!anchorBlockHashMembershipWitness) {
    throw new Error(`Operation anchor block ${operationAnchorBlockHash} is not in archive ${archiveRoot}`);
  }

  const finalization = await args.signer.signFrozenNotesEscapeDoorFinalization({
    operation,
    archiveRoot,
    amount,
    recipient: args.l1Recipient,
    anchorBlockHashMembershipWitness,
    lowNullifierMembershipWitnesses,
  });

  // Second-authorization-factor signatures, one per active note, under each owner's `tsk_m`.
  // `provenNoteHash` is the unique note hash for settled notes (see effects.nr `proven_note_hash`
  // docs), which is what the circuit recomputes and hashes into the auth message. Padding slots
  // get a zero signature inside `EscapeDoorInputNote.padding()`; the circuit's `is_active` gate
  // skips verification for them.
  const signatures = await Promise.all(
    args.notes.map((note, i) =>
      signEscapeDoorAuth(
        spendMetadata[i]!.masterTaggingSecretKey,
        spendMetadata[i]!.ownerAddressPreimage.publicKeys.masterTaggingPublicKey,
        note.provenNoteHash,
        args.l1Recipient,
      ),
    ),
  );

  const proofInputNotes = await buildProofInputNotes(
    args.node,
    args.notes,
    operation.spentNotes,
    lowNullifierMembershipWitnesses,
    operationAnchorBlockHash,
    signatures,
  );

  logger.info(`Generating real escape-door Noir proof for ${args.owner} (${operation.spentNotes.length} active notes)`);
  const proof = await generateFrozenNotesEscapeDoorProof(
    {
      chainId: portal.getChainId(),
      rollupVersion: await portal.getRollupVersion(),
      contractAddress: args.contract,
      archiveRoot,
      amount,
      l1Recipient: args.l1Recipient,
      blockHeader: operation.anchorBlockHeader,
      blockHeaderArchiveSiblingPath: anchorBlockHashMembershipWitness.siblingPath as Tuple<Fr, typeof ARCHIVE_HEIGHT>,
      notes: proofInputNotes,
    },
    { logger },
  );
  logger.info(`Generated escape-door proof (${proof.length} bytes)`);

  return { proof, finalization };
}

async function computeNoteNullifier(
  provenNoteHash: Fr,
  contractAddress: AztecAddress,
  masterNullifierHidingKey: GrumpkinScalar,
): Promise<Fr> {
  const appNullifierHidingKey = await computeAppNullifierHidingKey(masterNullifierHidingKey, contractAddress);
  const innerNullifier = await poseidon2HashWithSeparator(
    [provenNoteHash, appNullifierHidingKey],
    DomainSeparator.NOTE_NULLIFIER,
  );
  return await siloNullifier(contractAddress, innerNullifier);
}

async function buildProofInputNotes(
  node: AztecNode,
  inputNotes: NullificationEffectData[],
  inputNotesSpendMetadata: SpendValidationData[],
  lowNullifierMembershipWitnesses: NullifierMembershipWitness[],
  anchorBlockHash: BlockHash,
  signatures: EscapeDoorSignature[],
): Promise<Tuple<EscapeDoorInputNote, typeof MAX_FROZEN_NOTES_PER_ESCAPE_DOOR>> {
  const active = await Promise.all(
    inputNotes.map(async (n, i) => {
      const noteMembershipWitness = await node.getNoteHashMembershipWitness(anchorBlockHash, n.provenNoteHash);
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
        spend.masterNullifierHidingKey,
        signatures[i]!,
      );
    }),
  );

  // Reuse a single padding instance for every empty slot — the circuit ignores them since
  // `amount === 0n`.
  const padding = await EscapeDoorInputNote.padding();
  const padded = [...active, ...Array(MAX_FROZEN_NOTES_PER_ESCAPE_DOOR - active.length).fill(padding)];
  return padded as Tuple<EscapeDoorInputNote, typeof MAX_FROZEN_NOTES_PER_ESCAPE_DOOR>;
}
