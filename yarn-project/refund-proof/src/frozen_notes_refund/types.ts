import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import { ARCHIVE_HEIGHT, NOTE_HASH_TREE_HEIGHT, NULLIFIER_TREE_HEIGHT } from '@aztec/constants';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { Logger } from '@aztec/foundation/log';
import type { Tuple } from '@aztec/foundation/serialize';
import { MembershipWitness } from '@aztec/foundation/trees';
import { CompleteAddress } from '@aztec/stdlib/contract';
import type { PublicKey } from '@aztec/stdlib/keys';
import { NullifierLeafPreimage } from '@aztec/stdlib/trees';
import type { BlockHeader } from '@aztec/stdlib/tx';

import { GrumpkinPoseidonSignature } from '@oxide/oxide-lib/types.js';

// Must stay in lockstep with `FROZEN_NOTES_REFUND_NULLIFIER_COUNT` in
// `noir-projects/frozen_notes_refund/src/main.nr` and on the L1 portal.
export const FROZEN_NOTES_REFUND_NULLIFIER_COUNT = 10;

/**
 * Per-note witness fed into the refund circuit. `amount === 0n` marks the slot as padding.
 * Each note carries its own owner-binding material, so a single proof can spend notes belonging to
 * different owners.
 */
export class RefundInputNote {
  constructor(
    public readonly amount: bigint,
    public readonly randomness: Fr,
    public readonly noteNonce: Fr,
    public readonly noteMembershipWitness: MembershipWitness<typeof NOTE_HASH_TREE_HEIGHT>,
    public readonly lowNullifierPreimage: NullifierLeafPreimage,
    public readonly lowNullifierMembershipWitness: MembershipWitness<typeof NULLIFIER_TREE_HEIGHT>,
    /** Owner address, plus the `(public_keys, partial_address)` preimage that hashes to it. */
    public readonly ownerCompleteAddress: CompleteAddress,
    /** This owner's master nullifier hiding key (`nhk_m`); the circuit derives `nhk_app` from it. */
    public readonly nhkM: GrumpkinScalar,
    /**
     * Owner's master tagging public key (`tpk_m`) in raw point form. `PublicKeys` only carries
     * `tpkMHash`; the circuit verifies `hash_public_key(tpkM) == publicKeys.tpkMHash` for active
     * notes and uses this point as the schnorr verifying key for `signature` below.
     */
    public readonly tpkM: PublicKey,
    /**
     * Grumpkin-Schnorr-Poseidon2 signature under the owner's `tpkM` over the per-note auth message
     * (see `signFrozenNotesRefundAuth` in `@oxide/oxide-client`). Acts as a second authorization factor
     * alongside `nhkM`. Zero for padding slots; the circuit's `is_active` gate skips verification
     * there.
     */
    public readonly authSignature: GrumpkinPoseidonSignature,
  ) {}

  /**
   * Padding input note. `amount === 0n` makes the circuit skip every per-note check (membership,
   * non-membership, owner binding, auth signature), so the owner-derived material and auth signature
   * can be arbitrary; we just need a `CompleteAddress` that satisfies the type, hence the `random()`
   * call. The circuit ignores all of it.
   */
  static async padding(): Promise<RefundInputNote> {
    return new RefundInputNote(
      0n,
      Fr.zero(),
      Fr.zero(),
      new MembershipWitness<typeof NOTE_HASH_TREE_HEIGHT>(
        NOTE_HASH_TREE_HEIGHT,
        0n,
        Array(NOTE_HASH_TREE_HEIGHT).fill(Fr.zero()) as Tuple<Fr, typeof NOTE_HASH_TREE_HEIGHT>,
      ),
      NullifierLeafPreimage.empty(),
      new MembershipWitness<typeof NULLIFIER_TREE_HEIGHT>(
        NULLIFIER_TREE_HEIGHT,
        0n,
        Array(NULLIFIER_TREE_HEIGHT).fill(Fr.zero()) as Tuple<Fr, typeof NULLIFIER_TREE_HEIGHT>,
      ),
      await CompleteAddress.random(),
      GrumpkinScalar.zero(),
      (await CompleteAddress.random()).publicKeys.ivpkM,
      { sLo: Fr.zero(), sHi: Fr.zero(), eLo: Fr.zero(), eHi: Fr.zero() },
    );
  }
}

export interface FrozenNotesRefundProofInput {
  chainId: bigint;
  rollupVersion: bigint;
  l2Token: AztecAddress;
  archiveRoot: Fr;
  amount: bigint;
  l1Recipient: EthAddress;
  blockHeader: BlockHeader;
  blockHeaderArchiveSiblingPath: Tuple<Fr, typeof ARCHIVE_HEIGHT>;
  notes: Tuple<RefundInputNote, typeof FROZEN_NOTES_REFUND_NULLIFIER_COUNT>;
}

export interface FrozenNotesRefundProofOptions {
  logger?: Logger;
}
