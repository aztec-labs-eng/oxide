import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { Fr } from '@aztec/aztec.js/fields';
import type { ARCHIVE_HEIGHT } from '@aztec/constants';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { Logger } from '@aztec/foundation/log';
import type { Tuple } from '@aztec/foundation/serialize';
import type { CompleteAddress } from '@aztec/stdlib/contract';
import type { BlockHeader } from '@aztec/stdlib/tx';

import type { GrumpkinPoseidonSignature } from '@oxide/oxide-lib/types.js';

/**
 * Witnesses + public inputs the `unprocessed_message_escape_door` Noir circuit needs to refund a
 * single L1->L2 deposit whose message hit the L1 inbox but was never absorbed into a proven L2
 * block before the portal froze. One message per proof.
 *
 * No nullifier and no L1->L2 tree sibling path: the circuit only does a boundary check against
 * the freeze-archive tip's `next_available_leaf_index` plus a message-hash recomputation. The L1
 * portal independently verifies inbox membership against `INBOX.getRoot(checkpoint)`.
 */
export interface UnprocessedMessageEscapeDoorProofInput {
  // Public inputs (must match `TEEPortal.withdrawUnprocessedMessage` layout:
  //   [chainId, rollupVersion, l1Portal, archiveRoot, amount, l1Recipient, messageHash, messageLeafIndex]).
  chainId: bigint;
  rollupVersion: bigint;
  /** Originating L1 portal. Public; the L1 portal constrains it to `address(this)` when rebuilding the vector. */
  l1Portal: EthAddress;
  archiveRoot: Fr;
  amount: bigint;
  l1Recipient: EthAddress;
  /** Pre-computed L1->L2 message hash. The circuit recomputes from `(l1Portal, contractAddress, ..., messageLeafIndex)` and asserts equality. */
  messageHash: Fr;
  /** Inbox leaf index assigned at deposit time. The L1 portal derives the inbox checkpoint and subtree index from this. */
  messageLeafIndex: Fr;
  // Private inputs.
  /** L2 token contract. Private; bound into the recomputed `messageHash`. */
  contractAddress: AztecAddress;
  /** Rightmost block header in the frozen archive. The circuit constrains tip-ness via a shared sibling-path trick against `block_header.last_archive`. */
  blockHeader: BlockHeader;
  blockHeaderArchiveSiblingPath: Tuple<Fr, typeof ARCHIVE_HEIGHT>;
  /** Stealth secret the depositor passed at deposit time. */
  sharedSecret: Fr;
  /** L2 recipient bound into the deposit's stealth recipient hash. */
  l2Recipient: AztecAddress;
  /**
   * `l2Recipient`'s full address preimage (publicKeys + partialAddress that hash to `l2Recipient`).
   * The circuit asserts `AztecAddress::compute(publicKeys, partialAddress) == l2Recipient`, fixing
   * which `tpk_m` is valid for the signature below.
   */
  l2RecipientAddressPreimage: CompleteAddress;
  /**
   * Grumpkin-Schnorr-Poseidon2 signature under `l2RecipientAddressPreimage.publicKeys.tpk_m` over
   * the per-deposit auth message (see `signUnprocessedMessageExitAuth` in `@oxide/oxide-client`).
   * Second authorization factor: a leak of the deposit transcript alone is not sufficient to mint
   * a refund proof - the prover must also hold the `l2Recipient`'s master tagging secret key.
   */
  signature: GrumpkinPoseidonSignature;
}

export interface UnprocessedMessageEscapeDoorProofOptions {
  logger?: Logger;
}
