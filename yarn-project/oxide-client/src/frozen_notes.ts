import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { Contract } from '@aztec/aztec.js/contracts';
import type { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { ARCHIVE_HEIGHT } from '@aztec/constants';
import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import type { Tuple } from '@aztec/foundation/serialize';
import type { BlockHash } from '@aztec/stdlib/block';
import type { NullifierMembershipWitness } from '@aztec/stdlib/trees';

import type { TEEPortalContract } from '@oxide/l1-contracts';
import { computeNoteNullifier } from '@oxide/oxide-lib/hash.js';
import type {
  FrozenNotesRefundFinalizationOutput,
  GrumpkinPoseidonSignature,
  SpendValidationData,
  TeeSigner,
} from '@oxide/oxide-lib/types.js';
import { FROZEN_NOTES_REFUND_NULLIFIER_COUNT } from '@oxide/refund-proof/frozen_notes_refund/types.js';
import { RefundInputNote, generateFrozenNotesRefundProof } from '@oxide/refund-proof/index.js';

import type { ArchiveRef } from './archive_ref.js';
import { buildSeedCapsule } from './capsules.js';
import { signFrozenNotesRefundAuth } from './refund_signature.js';
import {
  type NullificationEffectData,
  type SpendMetadataResolver,
  buildTokenOperation,
  collectTokenEffects,
} from './token_operations_collector.js';

/**
 * Hard cap on how many notes a single frozen-notes (refund) proof can spend. Pick at most
 * this many from the candidates returned by {@link getRefundableFrozenNotes} when calling
 * {@link buildFrozenNotesRefundProof} or `l1Ops.refundFrozenNotes`. Mirrors the underlying circuit
 * constant `FROZEN_NOTES_REFUND_NULLIFIER_COUNT` (which is also the on-chain `TEEPortal.FROZEN_NOTES_REFUND_NULLIFIER_COUNT`).
 */
export const MAX_FROZEN_NOTES_PER_REFUND = FROZEN_NOTES_REFUND_NULLIFIER_COUNT;

const logger = createLogger('oxide-client:frozen_notes');

/**
 * Get frozen notes refundable by the `owner`
 */
export async function getRefundableFrozenNotes(
  portal: TEEPortalContract,
  contract: Contract,
  owner: AztecAddress,
  resolveSpendMetadata: SpendMetadataResolver,
): Promise<NullificationEffectData[]> {
  // To get the notes we simulate withdrawal of full balance and return the nullification effects.
  const balance: bigint = (await contract.methods.balance_of_private(owner).simulate({ from: owner })).result;
  if (balance === 0n) {
    return [];
  }

  const seedCapsule = buildSeedCapsule(contract.address);
  const simulation = await contract.methods
    .withdraw(owner, EthAddress.ZERO, balance, 0n, 0n)
    .with({ capsules: [seedCapsule] })
    .simulate({ from: owner });

  const candidates = collectTokenEffects(contract.address, simulation.offchainEffects).nullifiedNotes;

  // Now we filter out notes that were already spent/withdrawn
  const withdrawn = await Promise.all(
    candidates.map(async note => {
      const spendMeta = await resolveSpendMetadata(note);
      const nullifier = await computeNoteNullifier(
        note.provenNoteHash,
        contract.address,
        spendMeta.masterNullifierHidingKey,
      );
      return portal.isRefundNullifierSpent(nullifier);
    }),
  );
  return candidates.filter((_, i) => !withdrawn[i]);
}

export async function buildFrozenNotesRefundProof(
  portal: TEEPortalContract,
  args: {
    node: AztecNode;
    signer: TeeSigner;
    l2Token: AztecAddress;
    archive: ArchiveRef;
    l1Recipient: EthAddress;
    notes: NullificationEffectData[];
    /** User-funded tip the L1 portal deducts from `amount` and pays to whoever submits the refund tx. */
    processorTip: bigint;
    resolveSpendMetadata: SpendMetadataResolver;
  },
): Promise<{ proof: Buffer; finalization: FrozenNotesRefundFinalizationOutput }> {
  if (args.notes.some(n => n.amount.toBigInt() === 0n)) {
    throw new Error(`Cannot spend notes with amount 0`);
  }
  if (args.notes.length > MAX_FROZEN_NOTES_PER_REFUND) {
    throw new Error(`Cannot withdraw more than ${MAX_FROZEN_NOTES_PER_REFUND} notes in a single proof`);
  }

  const amount = args.notes.reduce((sum, n) => sum + n.amount.toBigInt(), 0n);

  const archiveRoot = args.archive.root;
  logger.info(
    `Building refund spend witness against archive ${archiveRoot} (${args.notes.length} notes, total ${amount})`,
  );

  const spendMetadata = await Promise.all(args.notes.map(args.resolveSpendMetadata));
  const { spentNotes, anchorBlockHeader } = await buildTokenOperation(
    args.node,
    args.l2Token,
    args.archive.checkpointEndBlock.header,
    { nullifiedNotes: args.notes, createdNotes: [], squashedTransientNotes: [], withdrawals: [], claims: [] },
    spendMetadata,
  );
  const anchorBlockHash = await anchorBlockHeader.hash();

  const noteNullifiers = await Promise.all(
    args.notes.map((note, i) =>
      computeNoteNullifier(note.provenNoteHash, args.l2Token, spendMetadata[i]!.masterNullifierHidingKey),
    ),
  );
  const lowNullifierMembershipWitnesses = await Promise.all(
    noteNullifiers.map(async nullifier => {
      try {
        const witness = await args.node.getLowNullifierMembershipWitness(anchorBlockHash, nullifier);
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
    anchorBlockHash,
  );
  if (!anchorBlockHashMembershipWitness) {
    throw new Error(`Operation anchor block ${anchorBlockHash} is not in archive ${archiveRoot}`);
  }

  // Sign the note refund requests by note owners' keys
  const authSignatures = await Promise.all(
    args.notes.map((note, i) =>
      signFrozenNotesRefundAuth(
        spendMetadata[i]!.masterTaggingSecretKey,
        spendMetadata[i]!.ownerAddressPreimage.publicKeys.masterTaggingPublicKey,
        note.provenNoteHash,
        args.l1Recipient,
      ),
    ),
  );

  const finalization = await args.signer.signFrozenNotesRefundFinalization({
    archiveRoot,
    notes: spentNotes,
    l1Recipient: args.l1Recipient,
    processorTip: args.processorTip,
    anchorBlockHeader,
    anchorBlockHashMembershipWitness,
    lowNullifierMembershipWitnesses,
    authSignatures,
  });

  const proofInputNotes = await buildProofInputNotes(
    args.node,
    args.notes,
    spentNotes,
    lowNullifierMembershipWitnesses,
    anchorBlockHash,
    authSignatures,
  );

  logger.info(`Generating real refund Noir proof (${spentNotes.length} active notes)`);
  const proof = await generateFrozenNotesRefundProof(
    {
      chainId: portal.getChainId(),
      rollupVersion: await portal.getRollupVersion(),
      l2Token: args.l2Token,
      archiveRoot,
      amount,
      processorTip: args.processorTip,
      l1Recipient: args.l1Recipient,
      blockHeader: anchorBlockHeader,
      blockHeaderArchiveSiblingPath: anchorBlockHashMembershipWitness.siblingPath as Tuple<Fr, typeof ARCHIVE_HEIGHT>,
      notes: proofInputNotes,
    },
    { logger },
  );
  logger.info(`Generated refund proof (${proof.length} bytes)`);

  return { proof, finalization };
}

async function buildProofInputNotes(
  node: AztecNode,
  inputNotes: NullificationEffectData[],
  inputNotesSpendMetadata: SpendValidationData[],
  lowNullifierMembershipWitnesses: NullifierMembershipWitness[],
  anchorBlockHash: BlockHash,
  authSignatures: GrumpkinPoseidonSignature[],
): Promise<Tuple<RefundInputNote, typeof MAX_FROZEN_NOTES_PER_REFUND>> {
  const active = await Promise.all(
    inputNotes.map(async (n, i) => {
      const noteMembershipWitness = await node.getNoteHashMembershipWitness(anchorBlockHash, n.provenNoteHash);
      if (!noteMembershipWitness) {
        throw new Error(`Missing note hash membership witness for ${n.provenNoteHash} at block ${anchorBlockHash}`);
      }

      const spend = inputNotesSpendMetadata[i];
      const nmw = lowNullifierMembershipWitnesses[i];
      return new RefundInputNote(
        n.amount.toBigInt(),
        n.randomness,
        n.metadataMaybeNoteNonce,
        noteMembershipWitness,
        nmw.leafPreimage,
        nmw.withoutPreimage(),
        spend.ownerAddressPreimage,
        spend.masterNullifierHidingKey,
        authSignatures[i]!,
      );
    }),
  );

  // Reuse a single padding instance for every empty slot — the circuit ignores them since
  // `amount === 0n`.
  const padding = await RefundInputNote.padding();
  const padded = [...active, ...Array(MAX_FROZEN_NOTES_PER_REFUND - active.length).fill(padding)];
  return padded as Tuple<RefundInputNote, typeof MAX_FROZEN_NOTES_PER_REFUND>;
}
