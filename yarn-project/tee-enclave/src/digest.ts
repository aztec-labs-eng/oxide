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
   * Per-exit L1 nullifier key, computed as `sha256(creation_tx_hash || message_hash)`. L1 stores
   * it in `$isWithdrawalSpent` to prevent replay of the same exit and otherwise treats it as
   * opaque.
   */
  withdrawalDigest: Buffer32;
  /** Outbox leaf hash for this exit. L1 rebuilds this from the withdraw params. */
  messageHash: Fr;
};

type FrozenNotesEscapeDoorFinalDigestInput = {
  bridge: BridgeContext;
  archiveRoot: Fr;
  amount: bigint;
  l1Recipient: EthAddress;
  nullifiers: Fr[];
  // The number of nullifiers that can be escaped in a single proof. The size of the above `nullifiers`
  // array must be less than or equal to this number.
  nullifierCount: number;
};

type FrozenMessageEscapeDoorFinalDigestInput = {
  bridge: BridgeContext;
  archiveRoot: Fr;
  amount: bigint;
  l1Recipient: EthAddress;
  siloedNullifier: Fr;
};

type UnprocessedMessageEscapeDoorFinalDigestInput = {
  bridge: BridgeContext;
  frozenArchiveRoot: Fr;
  amount: bigint;
  l1Recipient: EthAddress;
  messageHash: Fr;
  messageLeafIndex: Fr;
};

/**
 * Domain separator for the L1-verified finalization TEE attestation. Prepended
 * to the preimage so a signature produced for the finalization flow cannot
 * collide with any other SHA256-based digest the TEE emits. Must stay in
 * lockstep with `TEEPortal.sol::TEE_SIG_DOMAIN_EXIT_FINALIZED`.
 */
const TEE_SIG_DOMAIN_EXIT_FINALIZED = 2;

/**
 * Domain separator for the L1-verified frozen-notes forced exit (escape route via the L2 note set,
 * proven by the `frozen_notes_escape_door` circuit). Must stay in lockstep with
 * `TEEPortal.sol::TEE_SIG_DOMAIN_FROZEN_NOTES_ESCAPE_DOOR`.
 */
const TEE_SIG_DOMAIN_FROZEN_NOTES_ESCAPE_DOOR = 3;

/**
 * Domain separator for the L1-verified frozen-message (escape route for L1 deposits stuck on a
 * frozen portal before they could be claimed on L2). Must stay in lockstep with
 * `TEEPortal.sol::TEE_SIG_DOMAIN_FROZEN_MESSAGE_ESCAPE_DOOR`.
 */
const TEE_SIG_DOMAIN_FROZEN_MESSAGE_ESCAPE_DOOR = 4;

/**
 * Domain separator for the L1-verified unprocessed-message (escape route for L1 deposits whose
 * inbox messages never made it into a proven L2 block before freeze). Must stay in lockstep with
 * `TEEPortal.sol::TEE_SIG_DOMAIN_UNPROCESSED_MESSAGE_ESCAPE_DOOR`.
 */
const TEE_SIG_DOMAIN_UNPROCESSED_MESSAGE_ESCAPE_DOOR = 5;

export function buildWithdrawalFinalDigest(input: WithdrawalFinalDigestInput): Buffer32 {
  const preimage = Buffer.concat([
    Buffer.of(TEE_SIG_DOMAIN_EXIT_FINALIZED),
    input.archiveRoot.toBuffer(),
    input.withdrawalDigest.toBuffer(),
    input.messageHash.toBuffer(),
  ]);
  return new Buffer32(sha256(preimage));
}

// ---------------------------------------------------------------------------
// Escape-door digest builders.
//
// The public-input arrays below are baked-in three places that must agree byte-for-byte: this
// builder, the `TEEPortal.withdraw{FrozenNotes,FrozenMessage}` Solidity code that rebuilds
// publicInputs at finalization, and the Noir circuit's `pub` parameter ordering. The digest is
// `sha256(domain_byte || publicInputs)` — same domain byte the L1 portal prepends.
// ---------------------------------------------------------------------------

/**
 * Public-input layout the L1 portal rebuilds for `TEEPortal.withdrawFrozenNotes`, and the same
 * layout the `frozen_notes_escape_door` Noir circuit exposes as `pub` parameters:
 *
 * ```
 * [chainId, rollupVersion, contractAddress, archiveRoot, amount, l1Recipient,
 *  n_0, ..., n_{nullifierCount - 1}]
 * ```
 *
 * `nullifiers` is padded with `Fr.zero()` to `nullifierCount` slots — `0` is the canonical padding
 * sentinel (the L1 portal treats trailing zeros as inactive and the circuit emits 0 for unused slots).
 */
export function buildFrozenNotesEscapeDoorFinalDigest(input: FrozenNotesEscapeDoorFinalDigestInput): {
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
    Buffer.of(TEE_SIG_DOMAIN_FROZEN_NOTES_ESCAPE_DOOR),
    ...publicInputs.map(pi => pi.toBuffer()),
  ]);
  return { publicInputs, finalDigest: new Buffer32(sha256(preimage)) };
}

/**
 * Public-input layout the L1 portal rebuilds for `TEEPortal.withdrawFrozenMessage`, and the same
 * layout the `frozen_message_escape_door` Noir circuit exposes as `pub` parameters:
 *
 * ```
 * [chainId, rollupVersion, l1Portal, archiveRoot, amount, l1Recipient, siloedNullifier]
 * ```
 *
 * One deposit per proof — the circuit is single-message by design, so no padding is involved.
 */
export function buildFrozenMessageEscapeDoorFinalDigest(input: FrozenMessageEscapeDoorFinalDigestInput): {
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
    Buffer.of(TEE_SIG_DOMAIN_FROZEN_MESSAGE_ESCAPE_DOOR),
    ...publicInputs.map(pi => pi.toBuffer()),
  ]);
  return { publicInputs, finalDigest: new Buffer32(sha256(preimage)) };
}

/**
 * Public-input layout the L1 portal rebuilds for `TEEPortal.withdrawUnprocessedMessage`, and the
 * same layout the `unprocessed_message_escape_door` Noir circuit exposes as `pub` parameters:
 *
 * ```
 * [chainId, rollupVersion, l1Portal, frozenArchiveRoot, amount, l1Recipient,
 *  messageHash, messageLeafIndex]
 * ```
 *
 * `l1Portal` is the originating L1 portal — only that portal can write inbox messages tagged with
 * its own address, so pinning it as a public input ties the proof to a specific deposit flow. The
 * L2 token contract is bound transitively via the message-hash recomputation inside the circuit.
 *
 * One deposit per proof — the circuit is single-message by design, so no padding is involved.
 */
export function buildUnprocessedMessageEscapeDoorFinalDigest(input: UnprocessedMessageEscapeDoorFinalDigestInput): {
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
  ];
  const preimage = Buffer.concat([
    Buffer.of(TEE_SIG_DOMAIN_UNPROCESSED_MESSAGE_ESCAPE_DOOR),
    ...publicInputs.map(pi => pi.toBuffer()),
  ]);
  return { publicInputs, finalDigest: new Buffer32(sha256(preimage)) };
}
