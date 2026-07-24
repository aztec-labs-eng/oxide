// Translates the TS-side `FrozenNotesRefundProofInput` into the structured `InputMap` shape that
// `@aztec/noir-noir_js`'s `Noir.execute` expects for the frozen_notes_refund circuit. Field
// names (snake_case) and nesting must match the noir struct layout in
// `noir-projects/frozen_notes_refund/src/main.nr`.
import { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { MembershipWitness } from '@aztec/foundation/trees';
import type { PublicKeys } from '@aztec/stdlib/keys';
import type { BlockHeader } from '@aztec/stdlib/tx';

import type { FrozenNotesRefundProofInput, RefundInputNote } from './types.js';

/* eslint-disable camelcase */

export function buildNoirInput(input: FrozenNotesRefundProofInput): Record<string, unknown> {
  return {
    _chain_id: fieldStr(new Fr(input.chainId)),
    _rollup_version: fieldStr(new Fr(input.rollupVersion)),
    _l1_portal: { inner: fieldStr(input.l1Portal.toField()) },
    l2_token: { inner: fieldStr(input.l2Token.toField()) },
    frozen_archive_root: fieldStr(input.frozenArchiveRoot),
    amount: input.amount.toString(),
    processor_tip: input.processorTip.toString(),
    l1_recipient: { inner: fieldStr(input.l1Recipient.toField()) },
    block_header: mapBlockHeader(input.blockHeader),
    block_header_archive_sibling_path: input.blockHeaderArchiveSiblingPath.map(fieldStr),
    notes: input.notes.map(mapInputNote),
  };
}

function fieldStr(field: Fr): string {
  return field.toString();
}

function mapInputNote(note: RefundInputNote): Record<string, unknown> {
  return {
    amount: note.amount.toString(),
    randomness: fieldStr(note.randomness),
    note_nonce: fieldStr(note.noteNonce),
    note_membership_witness: mapMembershipWitness(note.noteMembershipWitness),
    low_nullifier_preimage: {
      nullifier: fieldStr(note.lowNullifierPreimage.leaf.nullifier),
      next_nullifier: fieldStr(note.lowNullifierPreimage.nextKey),
      next_index: Number(note.lowNullifierPreimage.nextIndex).toString(),
    },
    low_nullifier_membership_witness: mapMembershipWitness(note.lowNullifierMembershipWitness),
    owner: { inner: fieldStr(note.ownerCompleteAddress.address.toField()) },
    public_keys: mapPublicKeys(note.ownerCompleteAddress.publicKeys),
    partial_address: { inner: fieldStr(note.ownerCompleteAddress.partialAddress) },
    nhk_m: mapGrumpkinScalar(note.nhkM),
    owner_tpk_m: mapPoint(note.tpkM),
    // Noir `(EmbeddedCurveScalar, EmbeddedCurveScalar)` deserializes from a 2-element array of
    // `{ lo, hi }` objects.
    auth_signature: [
      { lo: fieldStr(note.authSignature.sLo), hi: fieldStr(note.authSignature.sHi) },
      { lo: fieldStr(note.authSignature.eLo), hi: fieldStr(note.authSignature.eHi) },
    ],
  };
}

function mapMembershipWitness<N extends number>(witness: MembershipWitness<N>): Record<string, unknown> {
  return {
    leaf_index: witness.leafIndex.toString(),
    sibling_path: witness.siblingPath.map(fieldStr),
  };
}

function mapBlockHeader(header: BlockHeader): Record<string, unknown> {
  return {
    last_archive: mapTreeSnapshot(header.lastArchive),
    state: {
      l1_to_l2_message_tree: mapTreeSnapshot(header.state.l1ToL2MessageTree),
      partial: {
        note_hash_tree: mapTreeSnapshot(header.state.partial.noteHashTree),
        nullifier_tree: mapTreeSnapshot(header.state.partial.nullifierTree),
        public_data_tree: mapTreeSnapshot(header.state.partial.publicDataTree),
      },
    },
    sponge_blob_hash: fieldStr(header.spongeBlobHash),
    global_variables: {
      chain_id: fieldStr(header.globalVariables.chainId),
      version: fieldStr(header.globalVariables.version),
      block_number: header.globalVariables.blockNumber.toString(),
      slot_number: fieldStr(new Fr(header.globalVariables.slotNumber)),
      timestamp: header.globalVariables.timestamp.toString(),
      coinbase: { inner: fieldStr(header.globalVariables.coinbase.toField()) },
      fee_recipient: { inner: fieldStr(header.globalVariables.feeRecipient.toField()) },
      gas_fees: {
        fee_per_da_gas: fieldStr(new Fr(header.globalVariables.gasFees.feePerDaGas)),
        fee_per_l2_gas: fieldStr(new Fr(header.globalVariables.gasFees.feePerL2Gas)),
      },
    },
    total_fees: fieldStr(header.totalFees),
    total_mana_used: fieldStr(header.totalManaUsed),
  };
}

function mapTreeSnapshot(snapshot: { root: Fr; nextAvailableLeafIndex: number }): Record<string, unknown> {
  return {
    root: fieldStr(snapshot.root),
    next_available_leaf_index: fieldStr(new Fr(snapshot.nextAvailableLeafIndex)),
  };
}

function mapPublicKeys(publicKeys: PublicKeys): Record<string, unknown> {
  return {
    npk_m_hash: fieldStr(publicKeys.npkMHash),
    ivpk_m: { inner: mapPoint(publicKeys.ivpkM) },
    ovpk_m_hash: fieldStr(publicKeys.ovpkMHash),
    tpk_m_hash: fieldStr(publicKeys.tpkMHash),
    mspk_m_hash: fieldStr(publicKeys.mspkMHash),
    fbpk_m_hash: fieldStr(publicKeys.fbpkMHash),
  };
}

function mapPoint(point: { x: Fr; y: Fr; isInfinite: boolean }): Record<string, unknown> {
  return {
    x: fieldStr(point.x),
    y: fieldStr(point.y),
    is_infinite: point.isInfinite,
  };
}

function mapGrumpkinScalar(scalar: GrumpkinScalar): Record<string, unknown> {
  return {
    hi: fieldStr(scalar.hi),
    lo: fieldStr(scalar.lo),
  };
}
