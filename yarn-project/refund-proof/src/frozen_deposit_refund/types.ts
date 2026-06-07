import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { Fr } from '@aztec/aztec.js/fields';
import type { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT, NULLIFIER_TREE_HEIGHT } from '@aztec/constants';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { Logger } from '@aztec/foundation/log';
import type { Tuple } from '@aztec/foundation/serialize';
import type { MembershipWitness } from '@aztec/foundation/trees';
import type { CompleteAddress } from '@aztec/stdlib/contract';
import type { PublicKey } from '@aztec/stdlib/keys';
import type { NullifierLeafPreimage } from '@aztec/stdlib/trees';
import type { BlockHeader } from '@aztec/stdlib/tx';

import type { GrumpkinPoseidonSignature } from '@oxide/oxide-lib/types.js';

/**
 * Witnesses + public inputs the `frozen_deposit_refund` Noir circuit needs to refund a
 * single L1->L2 deposit that never landed on L2 before the portal froze. One message per proof.
 * The trailing `siloed_nullifier` slot is the circuit's return value, so it isn't supplied here.
 */
export interface FrozenDepositRefundProofInput {
  // Public inputs (must match `TEEPortal.refundFrozenDeposit` layout).
  chainId: bigint;
  rollupVersion: bigint;
  l2Token: AztecAddress;
  archiveRoot: Fr;
  amount: bigint;
  processorTip: bigint;
  l1Recipient: EthAddress;
  // Private inputs.
  blockHeader: BlockHeader;
  blockHeaderArchiveSiblingPath: Tuple<Fr, typeof ARCHIVE_HEIGHT>;
  /** L1 portal that originated the deposit. Private; the membership check below pins it implicitly. */
  l1Portal: EthAddress;
  /** Stealth secret the depositor passed at deposit time. */
  messageSecret: Fr;
  /** L2 recipient bound into the deposit's stealth recipient hash. */
  l2Recipient: AztecAddress;
  /**
   * `l2Recipient`'s full address preimage (publicKeys + partialAddress that hash to `l2Recipient`).
   * The circuit asserts `AztecAddress::compute(publicKeys, partialAddress) == l2Recipient`, fixing
   * which `tpk_m` is valid for the auth signature below.
   */
  l2RecipientAddressPreimage: CompleteAddress;
  /** Inbox leaf index of the deposit message in the anchor block's L1->L2 message tree. */
  messageLeafIndex: Fr;
  /** Sibling path that proves message inclusion in `blockHeader.state.l1ToL2MessageTree`. */
  messageMembershipSiblingPath: Tuple<Fr, typeof L1_TO_L2_MSG_TREE_HEIGHT>;
  /** Low-leaf preimage + witness proving the claim nullifier is NOT in the anchor block's nullifier tree. */
  lowNullifierPreimage: NullifierLeafPreimage;
  lowNullifierMembershipWitness: MembershipWitness<typeof NULLIFIER_TREE_HEIGHT>;
  /**
   * `l2Recipient`'s master tagging public key (`tpk_m`) in raw point form. `PublicKeys` only carries
   * `tpkMHash`; the circuit verifies `hash_public_key(l2RecipientTpkM) == tpkMHash` and then uses this
   * point as the schnorr verifying key for `signature` below.
   */
  l2RecipientTpkM: PublicKey;
  /**
   * Grumpkin-Schnorr-Poseidon2 signature under `l2RecipientTpkM` over the per-deposit auth message (see
   * `signFrozenDepositRefundAuth` in `@oxide/oxide-client`). Second authorization factor: a leak of
   * the deposit witness alone is not sufficient to mint a refund proof - the prover must also hold
   * the `l2Recipient`'s master tagging secret key.
   */
  authSignature: GrumpkinPoseidonSignature;
}

export interface FrozenDepositRefundProofOptions {
  logger?: Logger;
}
