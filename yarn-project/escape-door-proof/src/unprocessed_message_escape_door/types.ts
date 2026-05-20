import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { Fr } from '@aztec/aztec.js/fields';
import type { ARCHIVE_HEIGHT } from '@aztec/constants';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { Logger } from '@aztec/foundation/log';
import type { Tuple } from '@aztec/foundation/serialize';
import type { BlockHeader } from '@aztec/stdlib/tx';

/**
 * Witnesses + public inputs the `unprocessed_message_escape_door` Noir circuit needs to refund a
 * single L1->L2 deposit whose message hit the L1 inbox but was never absorbed into a proven L2
 * block before the portal froze. One message per proof.
 *
 * No nullifier and no L1->L2 tree sibling path: the circuit only does a boundary check against
 * the freeze block's `next_available_leaf_index` plus a message-hash recomputation. The L1
 * portal independently verifies inbox membership against `INBOX.getRoot(checkpoint)`.
 */
export interface UnprocessedMessageEscapeDoorProofInput {
  // Public inputs (must match `TEEPortal.withdrawUnprocessedMessage` layout).
  chainId: bigint;
  rollupVersion: bigint;
  contractAddress: AztecAddress;
  archiveRoot: Fr;
  amount: bigint;
  l1Recipient: EthAddress;
  /** Pre-computed L1->L2 message hash. The circuit recomputes from `(l1Portal, ..., messageLeafIndex)` and asserts equality. */
  messageHash: Fr;
  /** Inbox leaf index assigned at deposit time. The L1 portal derives the inbox checkpoint and subtree index from this. */
  messageLeafIndex: Fr;
  /** L2 block number of the last block in the proven freeze checkpoint. Pins the Noir anchor block. */
  freezeBlockNumber: bigint;
  // Private inputs.
  /** The freeze block's header (block_number must equal `freezeBlockNumber`). */
  blockHeader: BlockHeader;
  blockHeaderArchiveSiblingPath: Tuple<Fr, typeof ARCHIVE_HEIGHT>;
  /** L1 portal that originated the deposit. Private; the recomputed `messageHash` pins it implicitly. */
  l1Portal: EthAddress;
  /** Stealth secret the depositor passed at deposit time. */
  sharedSecret: Fr;
  /** L2 recipient bound into the deposit's stealth recipient hash. */
  l2Recipient: AztecAddress;
}

export interface UnprocessedMessageEscapeDoorProofOptions {
  logger?: Logger;
}
