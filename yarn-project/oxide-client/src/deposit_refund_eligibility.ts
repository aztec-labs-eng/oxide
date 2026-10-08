import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec/constants';
import type { SiblingPath } from '@aztec/foundation/trees';
import type { BlockHash } from '@aztec/stdlib/block';
import { MerkleTreeId } from '@aztec/stdlib/trees';
import type { BlockHeader } from '@aztec/stdlib/tx';

import type { OxidePortalContract } from '@oxide/l1-contracts';
import {
  computeDepositMessageHash,
  computeSiloedDepositMessageNullifier,
} from '@oxide/oxide-lib/deposit_message_hashing.js';

import { type ArchiveRef, resolveFreezeArchive } from './archive_ref.js';
import type { ChainDataSource } from './chain_data_source.js';
import { PermanentError } from './errors.js';

/** The portal reads that give the hash of a deposit message. */
export type DepositPortalContext = Pick<
  OxidePortalContract,
  'address' | 'getChainId' | 'getL2Portal' | 'getRollupVersion'
>;

/** The portal reads of {@link classifyDepositRefund}. */
export type DepositRefundPortal = DepositPortalContext &
  Pick<OxidePortalContract, 'getFreezeArchive' | 'isRefundNullifierSpent'>;

/** An L1-to-L2 deposit as its recipient knows it: the portal `Deposit` event, the message preimage and a key. */
export interface DepositRefundCandidate {
  /** Hash of the deposit message, as the Inbox inserted it. */
  messageKey: Fr;
  /** Index of the message in the L1-to-L2 message tree. */
  messageLeafIndex: bigint;
  sharedSecretSalt: Fr;
  /** The credited amount of the `Deposit` event. */
  amount: bigint;
  recipient: AztecAddress;
  /** The refund nullifier derives from this key. A key that is not the key of `recipient` gives a wrong nullifier. */
  recipientMasterNullifierHidingKey: GrumpkinScalar;
}

/**
 * The refund path of a deposit at a frozen archive:
 * - `frozen-deposit`: the archive has the message, but not its nullifier. Use `refundFrozenDeposit`.
 * - `unprocessed-deposit`: the archive does not have the message. Use `refundUnprocessedDeposit`.
 * - `consumed`: an L2 transaction spent the deposit before the freeze. Its value is in notes, which
 *   `refundFrozenNotes` refunds.
 * - `refunded`: the portal recorded the nullifier. No deposit refund is possible.
 */
export type DepositRefundKind = 'frozen-deposit' | 'unprocessed-deposit' | 'consumed' | 'refunded';

export interface DepositRefundEligibility {
  kind: DepositRefundKind;
  /** The siloed deposit nullifier: an L2 spend emits it, and a deposit refund records it in the portal. */
  nullifier: Fr;
}

/**
 * Computes the deposit message hash and the siloed deposit nullifier. Throws a `PermanentError` if the hash is not
 * the message key of the deposit.
 */
export async function computeDepositRefundNullifier(
  portal: DepositPortalContext,
  deposit: DepositRefundCandidate,
): Promise<{ messageHash: Fr; siloedNullifier: Fr }> {
  const [l2Portal, rollupVersion] = await Promise.all([portal.getL2Portal(), portal.getRollupVersion()]);
  const messageHash = await computeDepositMessageHash(
    { l1Portal: portal.address, l1ChainId: portal.getChainId(), l2Portal, rollupVersion },
    {
      sharedSecretSalt: deposit.sharedSecretSalt,
      recipient: deposit.recipient,
      amount: deposit.amount,
      messageLeafIndex: new Fr(deposit.messageLeafIndex),
    },
  );
  if (!messageHash.equals(deposit.messageKey)) {
    throw new PermanentError(`Deposit preimage hashes to ${messageHash}, expected message key ${deposit.messageKey}`);
  }
  const siloedNullifier = await computeSiloedDepositMessageNullifier(
    l2Portal,
    messageHash,
    deposit.recipientMasterNullifierHidingKey,
  );
  return { messageHash, siloedNullifier };
}

/** True if `frozenTip` absorbed the L1-to-L2 message at `messageLeafIndex`. The deposit refund circuits use this rule. */
export function isAbsorbedAtFrozenTip(frozenTip: BlockHeader, messageLeafIndex: bigint): boolean {
  return messageLeafIndex < BigInt(frozenTip.state.l1ToL2MessageTree.nextAvailableLeafIndex);
}

/**
 * Gets the sibling path of a deposit message in the L1-to-L2 message tree at `blockHash`, or `undefined` if the tree
 * does not have the message. Throws a `PermanentError` if the tree has the message at a different leaf index.
 */
export async function getDepositMessageSiblingPath(
  chain: Pick<ChainDataSource, 'getL1ToL2MessageMembershipWitness'>,
  blockHash: BlockHash,
  deposit: Pick<DepositRefundCandidate, 'messageKey' | 'messageLeafIndex'>,
): Promise<SiblingPath<typeof L1_TO_L2_MSG_TREE_HEIGHT> | undefined> {
  const witness = await chain.getL1ToL2MessageMembershipWitness(blockHash, deposit.messageKey);
  if (!witness) {
    return undefined;
  }
  const [leafIndex, siblingPath] = witness;
  if (leafIndex !== deposit.messageLeafIndex) {
    throw new PermanentError(
      `Deposit witness leaf index ${leafIndex} does not match event leaf index ${deposit.messageLeafIndex}`,
    );
  }
  return siblingPath;
}

/**
 * Finds the refund path of a deposit at `archive` (default: the freeze archive of the portal, which exists only after
 * the freeze). It gives `frozen-deposit` or `unprocessed-deposit` only when the refund circuit and the portal accept
 * the deposit, apart from the authorization and the enclave signature. A failed read throws.
 */
export async function classifyDepositRefund(
  portal: DepositRefundPortal,
  chain: ChainDataSource,
  deposit: DepositRefundCandidate,
  archive?: ArchiveRef,
): Promise<DepositRefundEligibility> {
  const frozenTip = (archive ?? (await resolveFreezeArchive(portal, chain))).checkpointEndBlockHeader;
  const { siloedNullifier: nullifier } = await computeDepositRefundNullifier(portal, deposit);

  if (await portal.isRefundNullifierSpent(nullifier)) {
    return { kind: 'refunded', nullifier };
  }
  // The portal verifies Inbox membership against the root of the message's Inbox tree. It can compute that root
  // while the tree still takes messages, so an unprocessed deposit is refundable at once.
  if (!isAbsorbedAtFrozenTip(frozenTip, deposit.messageLeafIndex)) {
    return { kind: 'unprocessed-deposit', nullifier };
  }

  const frozenTipHash = await frozenTip.hash();
  if (!(await getDepositMessageSiblingPath(chain, frozenTipHash, deposit))) {
    throw new PermanentError(
      `Frozen tip ${frozenTipHash} absorbed leaf index ${deposit.messageLeafIndex}, but does not have deposit message ${deposit.messageKey}`,
    );
  }
  const [spent] = await chain.findLeavesIndexes(frozenTipHash, MerkleTreeId.NULLIFIER_TREE, [nullifier]);
  return { kind: spent === undefined ? 'frozen-deposit' : 'consumed', nullifier };
}
