import { Fr } from '@aztec/aztec.js/fields';
import { MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX } from '@aztec/constants';
import { Buffer32 } from '@aztec/foundation/buffer';
import { padArrayEnd } from '@aztec/foundation/collection';
import { poseidon2Hash } from '@aztec/foundation/crypto/poseidon';
import { sha256 } from '@aztec/foundation/crypto/sha256';
import type { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { BlockHash } from '@aztec/stdlib/block';

import { type PortalContext, TeeSignedData } from '@oxide/oxide-lib/types.js';

/**
 * Domain separators for different kinds of TEE signatures.
 */
const TEE_SIG_DOMAIN_NOTE = 0;
const TEE_SIG_DOMAIN_WITHDRAWAL = 1;
const TEE_SIG_DOMAIN_WITHDRAWAL_FINALIZED = 2;
const TEE_SIG_DOMAIN_FROZEN_NOTES_REFUND = 3;
const TEE_SIG_DOMAIN_FROZEN_DEPOSIT_REFUND = 4;
const TEE_SIG_DOMAIN_UNPROCESSED_DEPOSIT_REFUND = 5;

type OperationDigestInput = {
  anchorBlockHash: BlockHash;
  tokenAddress: AztecAddress;
  requiredNullifiers: Fr[];
  siloedNoteHashes: Fr[];
  withdrawalMessageHashes: Fr[];
};

async function buildOperationDigest(
  domain: number,
  input: OperationDigestInput & { signedCommitment: Fr },
): Promise<Fr> {
  if (input.requiredNullifiers.length > MAX_NULLIFIERS_PER_TX) {
    throw new Error(
      `Too many required nullifiers: got ${input.requiredNullifiers.length}, max ${MAX_NULLIFIERS_PER_TX}`,
    );
  }
  if (input.siloedNoteHashes.length > MAX_NOTE_HASHES_PER_TX) {
    throw new Error(`Too many siloed note hashes: got ${input.siloedNoteHashes.length}, max ${MAX_NOTE_HASHES_PER_TX}`);
  }
  if (input.withdrawalMessageHashes.length > MAX_L2_TO_L1_MSGS_PER_TX) {
    throw new Error(
      `Too many withdrawal message hashes: got ${input.withdrawalMessageHashes.length}, max ${MAX_L2_TO_L1_MSGS_PER_TX}`,
    );
  }
  const data = new TeeSignedData(
    domain,
    input.anchorBlockHash,
    input.tokenAddress,
    input.signedCommitment,
    padArrayEnd(input.requiredNullifiers, Fr.zero(), MAX_NULLIFIERS_PER_TX),
    padArrayEnd(input.siloedNoteHashes, Fr.zero(), MAX_NOTE_HASHES_PER_TX),
    padArrayEnd(input.withdrawalMessageHashes, Fr.zero(), MAX_L2_TO_L1_MSGS_PER_TX),
  );
  return await poseidon2Hash(data.toFields());
}

export function buildNoteOperationDigest(
  input: OperationDigestInput & {
    siloedNoteHash: Fr;
  },
): Promise<Fr> {
  return buildOperationDigest(TEE_SIG_DOMAIN_NOTE, { ...input, signedCommitment: input.siloedNoteHash });
}

export function buildWithdrawalOperationDigest(
  input: OperationDigestInput & {
    messageHash: Fr;
  },
): Promise<Fr> {
  return buildOperationDigest(TEE_SIG_DOMAIN_WITHDRAWAL, { ...input, signedCommitment: input.messageHash });
}

export function buildWithdrawalFinalDigest(input: {
  /**
   * Archive root that contains the first-phase operation anchor block hash.
   * L1 derives this from `Rollup.archiveAt(checkpointNumber)`.
   */
  archiveRoot: Fr;
  /**
   * Per-withdrawal id, computed as `sha256(creation_tx_hash || message_hash)`. L1 stores it in
   * `$isWithdrawalSpent` to prevent replay of the same withdrawal and otherwise treats it as opaque.
   */
  withdrawalId: Buffer32;
  /** Outbox leaf hash for this withdrawal. L1 rebuilds this from the withdraw params. */
  messageHash: Fr;
}): Buffer32 {
  const preimage = Buffer.concat([
    Buffer.of(TEE_SIG_DOMAIN_WITHDRAWAL_FINALIZED),
    input.archiveRoot.toBuffer(),
    input.withdrawalId.toBuffer(),
    input.messageHash.toBuffer(),
  ]);
  return new Buffer32(sha256(preimage));
}

// ---------------------------------------------------------------------------
// Refund digest builders.
//
// The public-input arrays below are baked-in three places that must agree byte-for-byte: this
// builder, the `TEEPortal.withdraw{FrozenNotes,FrozenDeposit}` Solidity code that rebuilds
// publicInputs at finalization, and the Noir circuit's `pub` parameter ordering. The digest is
// `sha256(domain_byte || publicInputs)` — same domain byte the L1 portal prepends.
// ---------------------------------------------------------------------------

/**
 * Public-input layout the L1 portal rebuilds for `TEEPortal.refundFrozenNotes`, and the same
 * layout the `frozen_notes_refund` Noir circuit exposes as `pub` parameters:
 *
 * ```
 * [chainId, rollupVersion, contractAddress, archiveRoot, amount, processorTip, l1Recipient,
 *  n_0, ..., n_{nullifierCount - 1}]
 * ```
 *
 * `nullifiers` is padded with `Fr.zero()` to `nullifierCount` slots — `0` is the canonical padding
 * sentinel (the L1 portal treats trailing zeros as inactive and the circuit emits 0 for unused slots).
 */
export function buildFrozenNotesRefundFinalDigest(input: {
  portal: PortalContext;
  archiveRoot: Fr;
  amount: bigint;
  processorTip: bigint;
  l1Recipient: EthAddress;
  nullifiers: Fr[];
  // The number of nullifiers that can be escaped in a single proof. The size of the above `nullifiers`
  // array must be less than or equal to this number.
  nullifierCount: number;
}): {
  publicInputs: Fr[];
  finalDigest: Buffer32;
} {
  if (input.nullifiers.length > input.nullifierCount) {
    throw new Error(
      `Frozen-notes public inputs: ${input.nullifiers.length} nullifiers exceeds slot count ${input.nullifierCount}`,
    );
  }
  const padded = input.nullifiers.concat(Array(input.nullifierCount - input.nullifiers.length).fill(Fr.zero()));
  const publicInputs = [
    new Fr(input.portal.l1ChainId),
    new Fr(input.portal.rollupVersion),
    input.portal.l2Portal.toField(),
    input.archiveRoot,
    new Fr(input.amount),
    new Fr(input.processorTip),
    input.l1Recipient.toField(),
    ...padded,
  ];
  const preimage = Buffer.concat([
    Buffer.of(TEE_SIG_DOMAIN_FROZEN_NOTES_REFUND),
    ...publicInputs.map(pi => pi.toBuffer()),
  ]);
  return { publicInputs, finalDigest: new Buffer32(sha256(preimage)) };
}

/**
 * Public-input layout the L1 portal rebuilds for `TEEPortal.refundFrozenDeposit`, and the same
 * layout the `frozen_deposit_refund` Noir circuit exposes as `pub` parameters:
 *
 * ```
 * [chainId, rollupVersion, l1Portal, archiveRoot, amount, processorTip, l1Recipient, siloedNullifier]
 * ```
 *
 * One deposit per proof — the circuit is single-message by design, so no padding is involved.
 */
export function buildFrozenDepositRefundFinalDigest(input: {
  portal: PortalContext;
  archiveRoot: Fr;
  amount: bigint;
  processorTip: bigint;
  l1Recipient: EthAddress;
  siloedNullifier: Fr;
}): {
  publicInputs: Fr[];
  finalDigest: Buffer32;
} {
  const publicInputs = [
    new Fr(input.portal.l1ChainId),
    new Fr(input.portal.rollupVersion),
    input.portal.l1Portal.toField(),
    input.archiveRoot,
    new Fr(input.amount),
    new Fr(input.processorTip),
    input.l1Recipient.toField(),
    input.siloedNullifier,
  ];
  const preimage = Buffer.concat([
    Buffer.of(TEE_SIG_DOMAIN_FROZEN_DEPOSIT_REFUND),
    ...publicInputs.map(pi => pi.toBuffer()),
  ]);
  return { publicInputs, finalDigest: new Buffer32(sha256(preimage)) };
}

export function buildUnprocessedDepositRefundFinalDigest(input: {
  portal: PortalContext;
  frozenArchiveRoot: Fr;
  amount: bigint;
  processorTip: bigint;
  l1Recipient: EthAddress;
  messageHash: Fr;
  messageLeafIndex: Fr;
  siloedNullifier: Fr;
}): {
  publicInputs: Fr[];
  finalDigest: Buffer32;
} {
  const publicInputs = [
    new Fr(input.portal.l1ChainId),
    new Fr(input.portal.rollupVersion),
    input.portal.l1Portal.toField(),
    input.frozenArchiveRoot,
    new Fr(input.amount),
    new Fr(input.processorTip),
    input.l1Recipient.toField(),
    input.messageHash,
    input.messageLeafIndex,
    input.siloedNullifier,
  ];
  const preimage = Buffer.concat([
    Buffer.of(TEE_SIG_DOMAIN_UNPROCESSED_DEPOSIT_REFUND),
    ...publicInputs.map(pi => pi.toBuffer()),
  ]);
  return { publicInputs, finalDigest: new Buffer32(sha256(preimage)) };
}
