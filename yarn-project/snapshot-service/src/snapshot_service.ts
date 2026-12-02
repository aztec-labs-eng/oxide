/**
 * This module is the package's browser-safe entry: it reaches no database, no world state and no node internals, so
 * a web app can bundle it. Every other module in the package is node-only.
 */
import { createAztecNodeClient } from '@aztec-labs/aztec.js/node';
import type { AztecNode } from '@aztec-labs/aztec.js/node';

/**
 * The slice of the node interface the oxide recovery flows rely on. A live node satisfies it trivially; after a
 * freeze the snapshot service serves the same methods pinned at the frozen block (WorldState witnesses +
 * BlockStore reads), so recovery never needs a full node. It is a superset of the `ChainDataSource` that the
 * `@oxide/oxide-client` flows take, so a snapshot can stand in for a node there too.
 */
export type SnapshotService = Pick<
  AztecNode,
  | 'getNodeInfo'
  | 'getL1ContractAddresses'
  | 'getCurrentMinFees'
  | 'getChainTips'
  | 'getContract'
  | 'getContractClass'
  | 'getPublicStorageAt'
  | 'getNullifierMembershipWitness'
  | 'getPublicLogsByTags'
  | 'getBlock'
  | 'getBlocks'
  | 'getBlockData'
  | 'getBlockNumber'
  | 'getCheckpointsData'
  | 'getTxEffect'
  | 'getTxReceipt'
  | 'getPrivateLogsByTags'
  | 'getBlockHashMembershipWitness'
  | 'getBlockHashMembershipWitnessAtArchive'
  | 'getPublicDataWitness'
  | 'getL2ToL1Messages'
  | 'getL2ToL1MembershipWitness'
  | 'getL1ToL2MessageIndex'
  | 'getL1ToL2MessageMembershipWitness'
  | 'getNoteHashMembershipWitness'
  | 'getLowNullifierMembershipWitness'
  | 'findLeavesIndexes'
>;

/** JSON-RPC client over a node or snapshot-service url; both speak the same subset of the node protocol. */
export function createSnapshotClient(url: string): SnapshotService {
  return createAztecNodeClient(url);
}
