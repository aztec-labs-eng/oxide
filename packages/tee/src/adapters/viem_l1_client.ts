import { type Hex, parseAbi, parseAbiItem, type PublicClient } from "viem";

import type { L1Client, L1Snapshot } from "../clients.js";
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

const teeRegistryAbi = parseAbi([
  "function isRegisteredTee(address) view returns (bool)",
]);

const portalAbi = parseAbi([
  "function $isWithdrawalSpent(bytes32 digest) view returns (bool)",
]);

const messageSentEvent = parseAbiItem(
  "event MessageSent(uint256 indexed checkpointNumber, uint256 index, bytes32 indexed hash, bytes16 rollingHash)",
);

export type ViemL1ClientOpts = {
  publicClient: PublicClient;
  outboxAddress: `0x${string}`;
  inboxAddress: `0x${string}`;
  teeRegistryAddress: `0x${string}`;
  portalAddress: `0x${string}`;
  // Block the Inbox was deployed in. Used as the `fromBlock` when scanning
  // `MessageSent` logs for a checkpoint. Defaults to 0 for test chains.
  inboxDeployBlock?: bigint;
  // Block tag used as the TEE's pinned L1 snapshot (returned by
  // `freezeFinalized`). Defaults to `'finalized'` which is what real
  // deployments want. Local anvil sandboxes can lag `finalized` behind the
  // tip indefinitely (and never advance it past test-deployed contracts),
  // so e2e tests can pass `'latest'` to bypass the lag.
  l1BlockTag?: "finalized" | "latest";
};

export class ViemL1Client implements L1Client {
  constructor(private readonly opts: ViemL1ClientOpts) {}

  async isWithdrawalSpent(withdrawalDigest: Buffer): Promise<boolean> {
    if (withdrawalDigest.length !== 32) {
      throw new Error(
        `withdrawal digest must be 32 bytes, got ${withdrawalDigest.length}`,
      );
    }
    return (await this.opts.publicClient.readContract({
      address: this.opts.portalAddress,
      abi: portalAbi,
      functionName: "$isWithdrawalSpent",
      args: [`0x${withdrawalDigest.toString("hex")}`],
    })) as boolean;
  }

  async freezeFinalized(): Promise<L1Snapshot> {
    const block = await this.opts.publicClient.getBlock({
      blockTag: this.opts.l1BlockTag ?? "finalized",
    });
    const number = block.number;
    const hash = hexToBuffer(block.hash);
    const { publicClient, inboxAddress, outboxAddress, teeRegistryAddress } =
      this.opts;
    return {
      number,
      hash,
      async getInboxRoot(checkpointNumber: bigint): Promise<Buffer> {
        const root = (await publicClient.readContract({
          address: inboxAddress,
          abi: inboxAbi,
          functionName: "getRoot",
          args: [checkpointNumber],
          blockNumber: number,
        })) as Hex;
        return hexToBuffer(root);
      },
      async getOutboxRoot(epochNumber: bigint): Promise<Buffer> {
        const root = (await publicClient.readContract({
          address: outboxAddress,
          abi: outboxAbi,
          functionName: "getRootData",
          args: [epochNumber],
          blockNumber: number,
        })) as Hex;
        return hexToBuffer(root);
      },
      async isRegisteredTee(address: Buffer): Promise<boolean> {
        if (address.length !== 20) {
          throw new Error(`tee address must be 20 bytes, got ${address.length}`);
        }
        const addr = (`0x${address.toString("hex")}`) as `0x${string}`;
        return (await publicClient.readContract({
          address: teeRegistryAddress,
          abi: teeRegistryAbi,
          functionName: "isRegisteredTee",
          args: [addr],
          blockNumber: number,
        })) as boolean;
      },
    };
  }

  // Reconstructs the checkpoint subtree from the `MessageSent(checkpointNumber,
  // index, hash, rollingHash)` events emitted at message-send time and returns
  // the path to `(globalLeafIndex % SIZE)`. `checkpointNumber` is derived from
  // the global leaf index the same way the Inbox does it (see `Inbox.sol`):
  //   `checkpointNumber = 1 + floor(globalLeafIndex / SIZE)`.
  // Caller must pass the exact block number the witness should be reconstructed
  // against, typically `snapshot.number` from `freezeFinalized()`.
  async getInboxSiblingPath(
    globalLeafIndex: bigint,
    toBlock: bigint,
  ): Promise<Buffer[]> {
    const size = 1n << BigInt(INBOX_TREE_HEIGHT);
    const checkpointNumber = 1n + globalLeafIndex / size;
    const subtreeIndex = globalLeafIndex % size;
    const logs = await this.opts.publicClient.getLogs({
      address: this.opts.inboxAddress,
      event: messageSentEvent,
      args: { checkpointNumber },
      fromBlock: this.opts.inboxDeployBlock ?? 0n,
      toBlock,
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
}

function hexToBuffer(hex: Hex): Buffer {
  return Buffer.from(hex.slice(2), "hex");
}
