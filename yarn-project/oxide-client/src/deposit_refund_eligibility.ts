import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import {
  INITIAL_CHECKPOINT_NUMBER,
  L1_TO_L2_MSG_SUBTREE_HEIGHT,
  type L1_TO_L2_MSG_TREE_HEIGHT,
} from '@aztec/constants';
import type { InboxContract } from '@aztec/ethereum/contracts';
import type { SiblingPath } from '@aztec/foundation/trees';
import type { BlockHash } from '@aztec/stdlib/block';
import { MerkleTreeId } from '@aztec/stdlib/trees';
import type { BlockHeader } from '@aztec/stdlib/tx';

import type { OxidePortalContract } from '@oxide/l1-contracts';
import {
  computeDepositMessageHash,
  computeSiloedDepositMessageNullifier,
} from '@oxide/oxide-lib/deposit_message_hashing.js';

import type { Hex } from 'viem';

import { type ArchiveRef, resolveFreezeArchive } from './archive_ref.js';
import type { ChainDataSource } from './chain_data_source.js';
import { PermanentError } from './errors.js';

/** The portal reads that give the hash of a deposit message and its nullifier. */
export type DepositPortalContext = Pick<
  OxidePortalContract,
  'address' | 'getChainId' | 'getL2Portal' | 'getRollupVersion'
>;

/** The portal reads of {@link classifyDepositRefund}. */
export type DepositRefundPortal = DepositPortalContext &
  Pick<OxidePortalContract, 'getFreezeArchive' | 'isRefundNullifierSpent'>;

/** The L1 Inbox read of {@link classifyDepositRefund}. */
export type DepositInbox = Pick<InboxContract, 'getContract'>;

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

/** The fields of a deposit that its message hash commits to, apart from the portal. */
export type DepositMessagePreimage = Pick<
  DepositRefundCandidate,
  'sharedSecretSalt' | 'recipient' | 'amount' | 'messageLeafIndex'
>;

/**
 * The refund path of a deposit at a frozen archive:
 * - `frozen-deposit`: the archive has the message, but not its nullifier. Use `refundFrozenDeposit`.
 * - `unprocessed-deposit`: the L1 Inbox has the message, but the archive does not. Use `refundUnprocessedDeposit`.
 * - `consumed`: an L2 transaction spent the deposit before the freeze. No deposit refund is possible. The deposit
 *   value went into notes, and `refundFrozenNotes` refunds the notes that are not spent at the freeze.
 * - `refunded`: the portal recorded the nullifier. No deposit refund is possible.
 */
export type DepositRefundKind = 'frozen-deposit' | 'unprocessed-deposit' | 'consumed' | 'refunded';

export interface DepositRefundEligibility {
  kind: DepositRefundKind;
  /** The siloed deposit nullifier: an L2 spend emits it, and a deposit refund records it in the portal. */
  nullifier: Fr;
}

/** Computes the hash of a deposit message to `portal`. Also gives the L2 portal, which the deposit nullifier uses. */
export async function computePortalDepositMessageHash(
  portal: DepositPortalContext,
  deposit: DepositMessagePreimage,
): Promise<{ messageHash: Fr; l2Portal: AztecAddress }> {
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
  return { messageHash, l2Portal };
}

/**
 * Computes the deposit message hash and the siloed deposit nullifier. Throws a `PermanentError` if the hash is not
 * the message key of the deposit.
 */
export async function computeDepositRefundNullifier(
  portal: DepositPortalContext,
  deposit: DepositRefundCandidate,
): Promise<{ messageHash: Fr; siloedNullifier: Fr }> {
  const { messageHash, l2Portal } = await computePortalDepositMessageHash(portal, deposit);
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
      `Deposit witness leaf index ${leafIndex} does not match deposit leaf index ${deposit.messageLeafIndex}`,
    );
  }
  return siblingPath;
}

/**
 * Gets the sibling path of a deposit message that `frozenTip` absorbed. Throws a `PermanentError` if the frozen tip did
 * not absorb the leaf index of the deposit, or if its tree does not have the message at that leaf index.
 */
export async function getFrozenDepositMessageSiblingPath(
  chain: Pick<ChainDataSource, 'getL1ToL2MessageMembershipWitness'>,
  frozenTip: BlockHeader,
  deposit: Pick<DepositRefundCandidate, 'messageKey' | 'messageLeafIndex'>,
): Promise<SiblingPath<typeof L1_TO_L2_MSG_TREE_HEIGHT>> {
  if (!isAbsorbedAtFrozenTip(frozenTip, deposit.messageLeafIndex)) {
    throw new PermanentError(
      `The frozen tip did not absorb the deposit message at leaf index ${deposit.messageLeafIndex}, so it is not a frozen deposit`,
    );
  }
  const frozenTipHash = await frozenTip.hash();
  const siblingPath = await getDepositMessageSiblingPath(chain, frozenTipHash, deposit);
  if (!siblingPath) {
    throw new PermanentError(
      `Frozen tip ${frozenTipHash} absorbed leaf index ${deposit.messageLeafIndex}, but does not have deposit message ${deposit.messageKey}`,
    );
  }
  return siblingPath;
}

/**
 * True if the L1 Inbox inserted the deposit message at its leaf index. The portal checks the same before it refunds an
 * unprocessed deposit: Inbox checkpoint `c` has the tree of leaf indices `(c - INITIAL_CHECKPOINT_NUMBER) * 2^h` to
 * `(c - INITIAL_CHECKPOINT_NUMBER + 1) * 2^h - 1`, where `h` is `L1_TO_L2_MSG_SUBTREE_HEIGHT`.
 */
async function isInInbox(
  inbox: DepositInbox,
  deposit: Pick<DepositRefundCandidate, 'messageKey' | 'messageLeafIndex'>,
): Promise<boolean> {
  const checkpointNumber =
    deposit.messageLeafIndex / BigInt(2 ** L1_TO_L2_MSG_SUBTREE_HEIGHT) + BigInt(INITIAL_CHECKPOINT_NUMBER);
  const logs = await inbox
    .getContract()
    .getEvents.MessageSent(
      { checkpointNumber, hash: deposit.messageKey.toString() as Hex },
      { fromBlock: 'earliest', toBlock: 'latest', strict: true },
    );
  return logs.some(log => log.args.index === deposit.messageLeafIndex);
}

/**
 * Finds the refund path of a deposit at `archive`. The default is the freeze archive of the portal, which exists only
 * after the freeze. The portal accepts a deposit refund only at the freeze archive. At that archive, the result is
 * `frozen-deposit` or `unprocessed-deposit` only when the refund circuit and the portal accept the deposit, apart from
 * the authorization and the enclave signature. To classify many deposits, resolve the freeze archive once and give it
 * as `archive`. A failed read throws.
 */
export async function classifyDepositRefund(
  portal: DepositRefundPortal,
  inbox: DepositInbox,
  chain: ChainDataSource,
  deposit: DepositRefundCandidate,
  archive?: ArchiveRef,
): Promise<DepositRefundEligibility> {
  const [{ checkpointEndBlockHeader: frozenTip }, { siloedNullifier: nullifier }] = await Promise.all([
    archive ?? resolveFreezeArchive(portal, chain),
    computeDepositRefundNullifier(portal, deposit),
  ]);

  if (await portal.isRefundNullifierSpent(nullifier)) {
    return { kind: 'refunded', nullifier };
  }
  // The portal verifies Inbox membership against the root of the message's Inbox tree. It can compute that root
  // while the tree still takes messages, so an unprocessed deposit is refundable at once.
  if (!isAbsorbedAtFrozenTip(frozenTip, deposit.messageLeafIndex)) {
    if (!(await isInInbox(inbox, deposit))) {
      throw new PermanentError(
        `The L1 Inbox does not have deposit message ${deposit.messageKey} at leaf index ${deposit.messageLeafIndex}`,
      );
    }
    return { kind: 'unprocessed-deposit', nullifier };
  }

  const frozenTipHash = await frozenTip.hash();
  const [, [spent]] = await Promise.all([
    getFrozenDepositMessageSiblingPath(chain, frozenTip, deposit),
    chain.findLeavesIndexes(frozenTipHash, MerkleTreeId.NULLIFIER_TREE, [nullifier]),
  ]);
  return { kind: spent === undefined ? 'frozen-deposit' : 'consumed', nullifier };
}
