import { Buffer32 } from '@aztec/foundation/buffer';
import { sha256 } from '@aztec/foundation/crypto/sha256';
import { Fr } from '@aztec/foundation/schemas';

type WithdrawalFinalDigestInput = {
  /**
   * Archive root that contains the first-phase operation anchor block hash.
   * L1 derives this from `Rollup.archiveAt(checkpointNumber)`.
   */
  archiveRoot: Fr;
  /**
   * Per-operation, per-exit L1 nullifier key produced by the first-phase TEE
   * Grumpkin Schnorr attestation (`TeeSigner.signExitFinalization` derives it as
   * `sha256(TeeSignedData(EXIT, ...).toFields())`). L1 treats it as opaque.
   */
  withdrawalDigest: Buffer32;
  /** Outbox leaf hash for this exit. L1 rebuilds this from the withdraw params. */
  messageHash: Fr;
};

type FrozenNotesEscapeDoorFinalDigestInput = {
  /** Frozen-notes verifier public inputs: archive, amount, recipient, padded nullifiers. */
  publicInputs: Fr[];
};

type FrozenMessageEscapeDoorFinalDigestInput = {
  /** Unclaimed-deposit verifier public inputs: chainId, rollupVersion, l2Bridge, archive, amount,
   *  l1Recipient, siloedNullifier. */
  publicInputs: Fr[];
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

export function buildWithdrawalFinalDigest(input: WithdrawalFinalDigestInput): Buffer32 {
  const preimage = Buffer.concat([
    Buffer.of(TEE_SIG_DOMAIN_EXIT_FINALIZED),
    input.archiveRoot.toBuffer(),
    input.withdrawalDigest.toBuffer(),
    input.messageHash.toBuffer(),
  ]);
  return new Buffer32(sha256(preimage));
}

export function buildFrozenNotesEscapeDoorFinalDigest(input: FrozenNotesEscapeDoorFinalDigestInput): Buffer32 {
  const preimage = Buffer.concat([
    Buffer.of(TEE_SIG_DOMAIN_FROZEN_NOTES_ESCAPE_DOOR),
    ...input.publicInputs.map(pi => pi.toBuffer()),
  ]);
  return new Buffer32(sha256(preimage));
}

export function buildFrozenMessageEscapeDoorFinalDigest(input: FrozenMessageEscapeDoorFinalDigestInput): Buffer32 {
  const preimage = Buffer.concat([
    Buffer.of(TEE_SIG_DOMAIN_FROZEN_MESSAGE_ESCAPE_DOOR),
    ...input.publicInputs.map(pi => pi.toBuffer()),
  ]);
  return new Buffer32(sha256(preimage));
}
