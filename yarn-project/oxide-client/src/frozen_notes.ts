import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { Contract } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import { ARCHIVE_HEIGHT, MAX_NOTE_HASH_READ_REQUESTS_PER_CALL } from '@aztec/constants';
import type { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import type { Tuple } from '@aztec/foundation/serialize';
import type { BlockHash } from '@aztec/stdlib/block';
import { type PublicKey, derivePublicKeyFromSecretKey } from '@aztec/stdlib/keys';
import { MerkleTreeId, type NullifierMembershipWitness } from '@aztec/stdlib/trees';

import type { OxidePortalContract } from '@oxide/l1-contracts';
import { computeNoteNullifier } from '@oxide/oxide-lib/hash.js';
import type {
  FrozenNotesRefundFinalizationOutput,
  GrumpkinPoseidonSignature,
  SpendValidationData,
  TeeSigner,
} from '@oxide/oxide-lib/types.js';
import { MAX_FROZEN_NOTES_PER_REFUND } from '@oxide/refund-proof/frozen_notes_refund/types.js';
import { RefundInputNote, generateFrozenNotesRefundProof } from '@oxide/refund-proof/index.js';

import { type ArchiveRef, resolveArchive } from './archive_ref.js';
import type { ChainDataSource } from './chain_data_source.js';
import { PermanentError } from './errors.js';
import { signFrozenNotesRefundAuth } from './refund_signature.js';
import {
  type NullificationEffectData,
  type SpendMetadataResolver,
  buildTokenOperation,
  collectAccountingEffects,
} from './token_operations_collector.js';

const logger = createLogger('oxide-client:frozen_notes');

/**
 * Get frozen notes refundable by the `owner`, judged against `archive` (default: the portal's freeze
 * archive, which is only set once the portal is frozen).
 *
 * A note is refundable if:
 * 1) unspent before the freeze
 * 2) present in the frozen archive
 * 3) and not already refunded on L1.
 */
export async function getRefundableFrozenNotes(
  portal: OxidePortalContract,
  contract: Contract,
  chain: ChainDataSource,
  owner: AztecAddress,
  resolveSpendMetadata: SpendMetadataResolver,
  archive?: ArchiveRef,
): Promise<NullificationEffectData[]> {
  let resolvedArchive = archive;
  if (resolvedArchive === undefined) {
    const freezeArchiveRoot = await portal.getFreezeArchive();
    if (freezeArchiveRoot.equals(Fr.ZERO)) {
      throw new Error(
        'Cannot get refundable frozen notes: portal is not frozen (pass an explicit archive to run pre-freeze).',
      );
    }
    resolvedArchive = await resolveArchive(chain, freezeArchiveRoot);
  }
  const anchorBlockHash = await resolvedArchive.checkpointEndBlockHeader.hash();

  const refundable: NullificationEffectData[] = [];
  for (let offset = 0; ; offset += MAX_NOTE_HASH_READ_REQUESTS_PER_CALL) {
    const { offchainEffects } = await contract.methods.enumerate_owned_notes(owner, offset).simulate({ from: owner });
    if (offchainEffects.length === 0) {
      break;
    }

    // Drop 0-amount notes: the refund circuit reserves amount==0 as its padding sentinel.
    const candidates = collectAccountingEffects(contract.address, offchainEffects).nullifiedNotes.filter(
      note => note.amount.toBigInt() !== 0n,
    );

    const nullifiers = await Promise.all(
      candidates.map(async note => {
        const spendMeta = await resolveSpendMetadata(note);
        return computeNoteNullifier(note.provenNoteHash, contract.address, spendMeta.masterNullifierHidingKey);
      }),
    );

    // One batched existence lookup per tree covers the whole page; the L1 refund-set reads run concurrently.
    const [inArchive, spentBeforeFreeze, refundedOnL1] = await Promise.all([
      chain.findLeavesIndexes(
        anchorBlockHash,
        MerkleTreeId.NOTE_HASH_TREE,
        candidates.map(note => note.provenNoteHash),
      ),
      chain.findLeavesIndexes(anchorBlockHash, MerkleTreeId.NULLIFIER_TREE, nullifiers),
      Promise.all(nullifiers.map(nullifier => portal.isRefundNullifierSpent(nullifier))),
    ]);

    for (let i = 0; i < candidates.length; i++) {
      if (inArchive[i] !== undefined && spentBeforeFreeze[i] === undefined && !refundedOnL1[i]) {
        refundable.push(candidates[i]!);
      }
    }

    if (offchainEffects.length < MAX_NOTE_HASH_READ_REQUESTS_PER_CALL) {
      break;
    }
  }
  return refundable;
}

export async function buildFrozenNotesRefundProof(
  portal: OxidePortalContract,
  args: {
    chain: ChainDataSource;
    signer: TeeSigner;
    l2Token: AztecAddress;
    archive: ArchiveRef;
    l1Recipient: EthAddress;
    notes: NullificationEffectData[];
    /** User-funded tip the L1 portal deducts from `amount` and pays to whoever submits the refund tx. */
    processorTip: bigint;
    resolveSpendMetadata: SpendMetadataResolver;
  },
): Promise<{ proof: Buffer; finalization: FrozenNotesRefundFinalizationOutput; publicInputs: Fr[] }> {
  if (args.notes.some(n => n.amount.toBigInt() === 0n)) {
    throw new PermanentError(`Cannot spend notes with amount 0`);
  }
  if (args.notes.length > MAX_FROZEN_NOTES_PER_REFUND) {
    throw new PermanentError(`Cannot withdraw more than ${MAX_FROZEN_NOTES_PER_REFUND} notes in a single proof`);
  }

  const amount = args.notes.reduce((sum, n) => sum + n.amount.toBigInt(), 0n);

  const frozenArchiveRoot = args.archive.root;
  logger.info(
    `Building refund spend witness against archive ${frozenArchiveRoot} (${args.notes.length} notes, total ${amount})`,
  );

  const spendMetadata = await Promise.all(args.notes.map(args.resolveSpendMetadata));
  const { spentNotes, anchorBlockHeader: frozenTip } = await buildTokenOperation(
    args.chain,
    args.l2Token,
    args.archive.checkpointEndBlockHeader,
    { nullifiedNotes: args.notes, createdNotes: [], squashedTransientNotes: [], withdrawals: [], deposits: [] },
    spendMetadata,
  );
  const frozenTipHash = await frozenTip.hash();

  const noteNullifiers = await Promise.all(
    args.notes.map((note, i) =>
      computeNoteNullifier(note.provenNoteHash, args.l2Token, spendMetadata[i]!.masterNullifierHidingKey),
    ),
  );
  const lowNullifierMembershipWitnesses = await Promise.all(
    noteNullifiers.map(async nullifier => {
      try {
        const witness = await args.chain.getLowNullifierMembershipWitness(frozenTipHash, nullifier);
        if (!witness) {
          throw new Error(`Missing low-nullifier witness for frozen note nullifier ${nullifier}`);
        }
        return witness;
      } catch (error) {
        throw new Error(`Could not compute low-nullifier witness for frozen note nullifier ${nullifier}: ${error}`);
      }
    }),
  );

  const frozenTipMembershipWitness = await args.chain.getBlockHashMembershipWitness(
    args.archive.witnessReferenceBlockNumber,
    frozenTipHash,
  );
  if (!frozenTipMembershipWitness) {
    throw new Error(`Frozen tip ${frozenTipHash} is not in archive ${frozenArchiveRoot}`);
  }

  // Sign the note refund requests by note owners' keys. `PublicKeys` only carries `fbpkMHash`, so
  // derive each owner's full `fbpk_m` point from its fallback secret to sign with and pass along.
  const fbpkMs = await Promise.all(
    spendMetadata.map(meta => derivePublicKeyFromSecretKey(meta.masterFallbackSecretKey)),
  );
  const authSignatures = await Promise.all(
    args.notes.map((note, i) =>
      signFrozenNotesRefundAuth(
        spendMetadata[i]!.masterFallbackSecretKey,
        fbpkMs[i]!,
        note.provenNoteHash,
        args.l1Recipient,
        args.processorTip,
      ),
    ),
  );

  const finalization = await args.signer.signFrozenNotesRefundFinalization({
    frozenArchiveRoot,
    notes: spentNotes,
    l1Recipient: args.l1Recipient,
    processorTip: args.processorTip,
    frozenTip,
    frozenTipMembershipWitness,
    lowNullifierMembershipWitnesses,
    fbpkMs,
    authSignatures,
  });

  const proofInputNotes = await buildProofInputNotes(
    args.chain,
    args.notes,
    spentNotes,
    lowNullifierMembershipWitnesses,
    frozenTipHash,
    fbpkMs,
    authSignatures,
  );

  logger.info(`Generating real refund Noir proof (${spentNotes.length} active notes)`);
  const { proof, publicInputs } = await generateFrozenNotesRefundProof(
    {
      chainId: portal.getChainId(),
      rollupVersion: await portal.getRollupVersion(),
      l1Portal: portal.address,
      l2Token: args.l2Token,
      frozenArchiveRoot,
      amount,
      processorTip: args.processorTip,
      l1Recipient: args.l1Recipient,
      frozenTip,
      frozenTipSiblingPath: frozenTipMembershipWitness.siblingPath as Tuple<Fr, typeof ARCHIVE_HEIGHT>,
      notes: proofInputNotes,
    },
    { logger },
  );
  logger.info(`Generated refund proof (${proof.length} bytes)`);

  return { proof, finalization, publicInputs };
}

async function buildProofInputNotes(
  chain: ChainDataSource,
  inputNotes: NullificationEffectData[],
  inputNotesSpendMetadata: SpendValidationData[],
  lowNullifierMembershipWitnesses: NullifierMembershipWitness[],
  frozenTipHash: BlockHash,
  fbpkMs: PublicKey[],
  authSignatures: GrumpkinPoseidonSignature[],
): Promise<Tuple<RefundInputNote, typeof MAX_FROZEN_NOTES_PER_REFUND>> {
  const active = await Promise.all(
    inputNotes.map(async (n, i) => {
      const noteMembershipWitness = await chain.getNoteHashMembershipWitness(frozenTipHash, n.provenNoteHash);
      if (!noteMembershipWitness) {
        throw new Error(`Missing note hash membership witness for ${n.provenNoteHash} at block ${frozenTipHash}`);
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
        fbpkMs[i]!,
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
