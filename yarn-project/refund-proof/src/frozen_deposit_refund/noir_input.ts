// Translates the TS-side `FrozenDepositRefundProofInput` into the structured `InputMap` shape that
// `@aztec/noir-noir_js`'s `Noir.execute` expects for the frozen_deposit_refund circuit.
// Field names (snake_case) and nesting must match the noir struct layout in
// `noir-projects/frozen_deposit_refund/src/main.nr`.
import { Fr } from '@aztec/aztec.js/fields';
import type { GrumpkinScalar } from '@aztec/foundation/curves/grumpkin';
import type { MembershipWitness } from '@aztec/foundation/trees';
import type { PublicKeys } from '@aztec/stdlib/keys';
import type { BlockHeader } from '@aztec/stdlib/tx';

import type { FrozenDepositRefundProofInput } from './types.js';

/* eslint-disable camelcase */

export function buildFrozenDepositRefundNoirInput(input: FrozenDepositRefundProofInput): Record<string, unknown> {
  return {
    chain_id: fieldStr(new Fr(input.chainId)),
    rollup_version: fieldStr(new Fr(input.rollupVersion)),
    l2_token: { inner: fieldStr(input.l2Token.toField()) },
    frozen_archive_root: fieldStr(input.archiveRoot),
    amount: input.amount.toString(),
    processor_tip: input.processorTip.toString(),
    l1_recipient: { inner: fieldStr(input.l1Recipient.toField()) },
    block_header: mapBlockHeader(input.blockHeader),
    block_header_archive_sibling_path: input.blockHeaderArchiveSiblingPath.map(fieldStr),
    l1_portal: { inner: fieldStr(input.l1Portal.toField()) },
    shared_secret_salt: fieldStr(input.sharedSecretSalt),
    l2_recipient: { inner: fieldStr(input.l2Recipient.toField()) },
    l2_recipient_public_keys: mapPublicKeys(input.l2RecipientAddressPreimage.publicKeys),
    l2_recipient_partial_address: { inner: fieldStr(input.l2RecipientAddressPreimage.partialAddress) },
    l2_recipient_tpk_m: mapPoint(input.l2RecipientTpkM),
    l2_recipient_nhk_m: mapGrumpkinScalar(input.l2RecipientNhkM),
    message_leaf_index: fieldStr(input.messageLeafIndex),
    message_membership_sibling_path: input.messageMembershipSiblingPath.map(fieldStr),
    low_nullifier_preimage: {
      nullifier: fieldStr(input.lowNullifierPreimage.leaf.nullifier),
      next_nullifier: fieldStr(input.lowNullifierPreimage.nextKey),
      next_index: Number(input.lowNullifierPreimage.nextIndex).toString(),
    },
    low_nullifier_membership_witness: mapMembershipWitness(input.lowNullifierMembershipWitness),
    // Noir `(EmbeddedCurveScalar, EmbeddedCurveScalar)` deserializes from a 2-element array of
    // `{ lo, hi }` objects.
    auth_signature: [
      { lo: fieldStr(input.authSignature.sLo), hi: fieldStr(input.authSignature.sHi) },
      { lo: fieldStr(input.authSignature.eLo), hi: fieldStr(input.authSignature.eHi) },
    ],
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

function fieldStr(field: Fr): string {
  return field.toString();
}

function mapGrumpkinScalar(scalar: GrumpkinScalar): Record<string, unknown> {
  return {
    hi: fieldStr(scalar.hi),
    lo: fieldStr(scalar.lo),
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
