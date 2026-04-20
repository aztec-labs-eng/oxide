import { type Hex, parseAbi, parseAbiItem, type PublicClient } from "viem";

import type { L1Client, L1FinalizedBlock } from "../clients.js";
import { INBOX_TREE_HEIGHT } from "../clients.js";
import { MerkleTree } from "../merkle.js";

// L1 reads the TEE depends on. Inbox verification reconstructs the
// checkpoint subtree from `MessageSent` events and verifies the root
// against `Inbox.getRoot(checkpointNumber)` - going through L1 (not an
// L2-node-asserted root) is the whole point: the TEE must not trust the
// L2 about L1 state. Outbox verification uses `Outbox.getRootData(epoch)`.
const outboxAbi = parseAbi([
  "function getRootData(uint256 epoch) view returns (bytes32)",
]);

const inboxAbi = parseAbi([
  "function getRoot(uint256 checkpointNumber) view returns (bytes32)",
]);

const messageSentEvent = parseAbiItem(
  "event MessageSent(uint256 indexed checkpointNumber, uint256 index, bytes32 indexed hash, bytes16 rollingHash)",
);

export type ViemL1ClientOpts = {
  publicClient: PublicClient;
  outboxAddress: `0x${string}`;
  inboxAddress: `0x${string}`;
  // Block the Inbox was deployed in. Used as the `fromBlock` when scanning
  // `MessageSent` logs for a checkpoint. Defaults to 0 for test chains.
  inboxDeployBlock?: bigint;
};

export class ViemL1Client implements L1Client {
  constructor(private readonly opts: ViemL1ClientOpts) {}

  async getFinalizedBlock(): Promise<L1FinalizedBlock> {
    const block = await this.opts.publicClient.getBlock({ blockTag: "finalized" });
    return {
      number: block.number,
      hash: hexToBuffer(block.hash),
    };
  }

  async getInboxRoot(checkpointNumber: bigint): Promise<Buffer> {
    const root = (await this.opts.publicClient.readContract({
      address: this.opts.inboxAddress,
      abi: inboxAbi,
      functionName: "getRoot",
      args: [checkpointNumber],
    })) as Hex;
    return hexToBuffer(root);
  }

  // Reconstructs the checkpoint subtree from the `MessageSent(checkpointNumber,
  // index, hash, rollingHash)` events emitted at message-send time and returns
  // the path to `(globalLeafIndex % SIZE)`. `checkpointNumber` is derived from
  // the global leaf index the same way the Inbox does it (see `Inbox.sol`):
  //   `checkpointNumber = 1 + floor(globalLeafIndex / SIZE)`.
  async getInboxSiblingPath(globalLeafIndex: bigint): Promise<Buffer[]> {
    const size = 1n << BigInt(INBOX_TREE_HEIGHT);
    const checkpointNumber = 1n + globalLeafIndex / size;
    const subtreeIndex = globalLeafIndex % size;
    const logs = await this.opts.publicClient.getLogs({
      address: this.opts.inboxAddress,
      event: messageSentEvent,
      args: { checkpointNumber },
      fromBlock: this.opts.inboxDeployBlock ?? 0n,
      toBlock: "latest",
    });
    const leaves: Buffer[] = new Array(Number(size)).fill(null).map(() => Buffer.alloc(32));
    for (const log of logs) {
      const args = log.args as { index?: bigint; hash?: Hex };
      if (args.index === undefined || args.hash === undefined) {
        throw new Error(
          `MessageSent log missing index/hash: tx=${log.transactionHash} logIndex=${log.logIndex}`,
        );
      }
      const slot = args.index % size;
      leaves[Number(slot)] = hexToBuffer(args.hash);
    }
    const tree = new MerkleTree(INBOX_TREE_HEIGHT, leaves);
    return tree.siblingPath(subtreeIndex);
  }

  async getOutboxRoot(epochNumber: bigint): Promise<Buffer> {
    const root = (await this.opts.publicClient.readContract({
      address: this.opts.outboxAddress,
      abi: outboxAbi,
      functionName: "getRootData",
      args: [epochNumber],
    })) as Hex;
    return hexToBuffer(root);
  }
}

function hexToBuffer(hex: Hex): Buffer {
  return Buffer.from(hex.slice(2), "hex");
}
