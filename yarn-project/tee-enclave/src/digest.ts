import { Fr } from '@aztec/aztec.js/fields';
import { Buffer32 } from '@aztec/foundation/buffer';
import { sha256 } from '@aztec/foundation/crypto/sha256';
import type { EthAddress } from '@aztec/foundation/eth-address';

import type { BridgeContext } from '@oxide/oxide-lib/types.js';

type WithdrawalFinalDigestInput = {
  /**
   * Archive root that contains the first-phase operation anchor block hash.
   * L1 derives this from `Rollup.archiveAt(checkpointNumber)`.
   */
  archiveRoot: Fr;
  /**
   * Per-withdrawal L1 nullifier key, computed as `sha256(creation_tx_hash || message_hash)`. L1 stores
   * it in `$isWithdrawalSpent` to prevent replay of the same withdrawal and otherwise treats it as
   * opaque.
   */
  withdrawalDigest: Buffer32;
  /** Outbox leaf hash for this withdrawal. L1 rebuilds this from the withdraw params. */
  messageHash: Fr;
};

type FrozenNotesRefundFinalDigestInput = {
  bridge: BridgeContext;
  archiveRoot: Fr;
  amount: bigint;
  l1Recipient: EthAddress;
  nullifiers: Fr[];
  // The number of nullifiers that can be escaped in a single proof. The size of the above `nullifiers`
  // array must be less than or equal to this number.
  nullifierCount: number;
};

type FrozenDepositRefundFinalDigestInput = {
  bridge: BridgeContext;
  archiveRoot: Fr;
  amount: bigint;
  l1Recipient: EthAddress;
  siloedNullifier: Fr;
};

type UnprocessedDepositRefundFinalDigestInput = {
  bridge: BridgeContext;
  frozenArchiveRoot: Fr;
  amount: bigint;
  l1Recipient: EthAddress;
  messageHash: Fr;
  messageLeafIndex: Fr;
  siloedNullifier: Fr;
};

/**
 * Domain separators for different kinds of TEE signatures.
 */
const TEE_SIG_DOMAIN_WITHDRAWAL_FINALIZED = 2;
const TEE_SIG_DOMAIN_FROZEN_NOTES_REFUND = 3;
const TEE_SIG_DOMAIN_FROZEN_DEPOSIT_REFUND = 4;
const TEE_SIG_DOMAIN_UNPROCESSED_DEPOSIT_REFUND = 5;

export function buildWithdrawalFinalDigest(input: WithdrawalFinalDigestInput): Buffer32 {
  const preimage = Buffer.concat([
    Buffer.of(TEE_SIG_DOMAIN_WITHDRAWAL_FINALIZED),
    input.archiveRoot.toBuffer(),
    input.withdrawalDigest.toBuffer(),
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
 * [chainId, rollupVersion, contractAddress, archiveRoot, amount, l1Recipient,
 *  n_0, ..., n_{nullifierCount - 1}]
 * ```
 *
 * `nullifiers` is padded with `Fr.zero()` to `nullifierCount` slots — `0` is the canonical padding
 * sentinel (the L1 portal treats trailing zeros as inactive and the circuit emits 0 for unused slots).
 */
export function buildFrozenNotesRefundFinalDigest(input: FrozenNotesRefundFinalDigestInput): {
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
    new Fr(input.bridge.l1ChainId),
    new Fr(input.bridge.rollupVersion),
    input.bridge.l2Bridge.toField(),
    input.archiveRoot,
    new Fr(input.amount),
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
 * [chainId, rollupVersion, l1Portal, archiveRoot, amount, l1Recipient, siloedNullifier]
 * ```
 *
 * One deposit per proof — the circuit is single-message by design, so no padding is involved.
 */
export function buildFrozenDepositRefundFinalDigest(input: FrozenDepositRefundFinalDigestInput): {
  publicInputs: Fr[];
  finalDigest: Buffer32;
} {
  const publicInputs = [
    new Fr(input.bridge.l1ChainId),
    new Fr(input.bridge.rollupVersion),
    input.bridge.l1Portal.toField(),
    input.archiveRoot,
    new Fr(input.amount),
    input.l1Recipient.toField(),
    input.siloedNullifier,
  ];
  const preimage = Buffer.concat([
    Buffer.of(TEE_SIG_DOMAIN_FROZEN_DEPOSIT_REFUND),
    ...publicInputs.map(pi => pi.toBuffer()),
  ]);
  return { publicInputs, finalDigest: new Buffer32(sha256(preimage)) };
}

export function buildUnprocessedDepositRefundFinalDigest(input: UnprocessedDepositRefundFinalDigestInput): {
  publicInputs: Fr[];
  finalDigest: Buffer32;
} {
  const publicInputs = [
    new Fr(input.bridge.l1ChainId),
    new Fr(input.bridge.rollupVersion),
    input.bridge.l1Portal.toField(),
    input.frozenArchiveRoot,
    new Fr(input.amount),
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
