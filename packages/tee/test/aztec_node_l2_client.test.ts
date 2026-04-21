import { describe, expect, it } from "vitest";

import { Fr } from "@aztec/foundation/curves/bn254";
import { AztecAddress } from "@aztec/stdlib/aztec-address";
import { BlockHash } from "@aztec/stdlib/block";
import type { AztecNode } from "@aztec/stdlib/interfaces/client";

import { AztecNodeL2Client } from "../src/adapters/aztec_node_l2_client.js";

const fr = (value: number | bigint) => new Fr(BigInt(value));

type FakeBlock = {
  hash: () => Promise<BlockHash>;
  header: {
    lastArchive: {
      root: Fr;
    };
  };
};

function makeBlock(hash: Fr, parentArchive: Fr): FakeBlock {
  return {
    hash: async () => new BlockHash(hash),
    header: {
      lastArchive: { root: parentArchive },
    },
  };
}

function makeNode(
  byHash: Map<string, FakeBlock>,
  byArchive: Map<string, FakeBlock>,
): AztecNode {
  return {
    getBlockByHash: async (hash: BlockHash) => byHash.get(hash.toString()) as never,
    getBlockByArchive: async (archive: Fr) =>
      byArchive.get(archive.toString()) as never,
  } as unknown as AztecNode;
}

describe("AztecNodeL2Client.isAncestor", () => {
  it("walks the archive-linked canonical chain", async () => {
    const genesisArchive = fr(0x01);
    const archiveA = fr(0x0a);
    const archiveB = fr(0x0b);
    const hashA = fr(0xa1);
    const hashB = fr(0xb1);
    const hashC = fr(0xc1);

    const blockA = makeBlock(hashA, genesisArchive);
    const blockB = makeBlock(hashB, archiveA);
    const blockC = makeBlock(hashC, archiveB);
    const client = new AztecNodeL2Client({
      node: makeNode(
        new Map([
          [hashA.toString(), blockA],
          [hashB.toString(), blockB],
          [hashC.toString(), blockC],
        ]),
        new Map([
          [archiveA.toString(), blockA],
          [archiveB.toString(), blockB],
        ]),
      ),
      bridgeAddress: AztecAddress.fromNumber(1),
    });

    await expect(client.isAncestor(hashA, hashC)).resolves.toBe(true);
    await expect(client.isAncestor(hashB, hashC)).resolves.toBe(true);
  });

  it("returns false when the candidate hash is not on the descendant chain", async () => {
    const genesisArchive = fr(0x01);
    const archiveA = fr(0x0a);
    const archiveB = fr(0x0b);
    const hashA = fr(0xa1);
    const hashC = fr(0xc1);
    const offChain = fr(0xd1);

    const blockA = makeBlock(hashA, genesisArchive);
    const blockC = makeBlock(hashC, archiveB);
    const client = new AztecNodeL2Client({
      node: makeNode(
        new Map([
          [hashA.toString(), blockA],
          [hashC.toString(), blockC],
        ]),
        new Map([
          [archiveA.toString(), blockA],
          [archiveB.toString(), makeBlock(fr(0xb1), archiveA)],
        ]),
      ),
      bridgeAddress: AztecAddress.fromNumber(1),
    });

    await expect(client.isAncestor(offChain, hashC)).resolves.toBe(false);
  });

  it("throws when the descendant block is missing", async () => {
    const client = new AztecNodeL2Client({
      node: makeNode(new Map(), new Map()),
      bridgeAddress: AztecAddress.fromNumber(1),
    });

    await expect(client.isAncestor(fr(0xa1), fr(0xc1))).rejects.toThrow(
      /no canonical block for descendant hash/,
    );
  });
});
