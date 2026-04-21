import type { Fr } from "@aztec/foundation/curves/bn254";
import type { AztecAddress } from "@aztec/stdlib/aztec-address";
import { BlockHash } from "@aztec/stdlib/block";
import type { AztecNode } from "@aztec/stdlib/interfaces/client";
import { TxHash } from "@aztec/stdlib/tx";

import type { L2Client, L2TxEffect } from "../clients.js";
import { decodeOxideBindings } from "./oxide_binding_log.js";

export type AztecNodeL2ClientOpts = {
  node: AztecNode;
  bridgeAddress: AztecAddress;
};

export class AztecNodeL2Client implements L2Client {
  constructor(private readonly opts: AztecNodeL2ClientOpts) {}

  async getBlockHash(): Promise<Fr> {
    const { node } = this.opts;
    const blockNumber = await node.getBlockNumber();
    const header = await node.getBlockHeader(blockNumber);
    if (!header) {
      throw new Error(`no block header at height ${blockNumber}`);
    }
    return header.hash();
  }

  async getTxEffect(txHash: Fr): Promise<L2TxEffect> {
    const { node, bridgeAddress } = this.opts;
    const indexed = await node.getTxEffect(TxHash.fromField(txHash));
    if (!indexed) {
      throw new Error(`no tx effect for txHash=${txHash.toString()}`);
    }
    const effect = indexed.data;
    return {
      blockHash: indexed.l2BlockHash,
      nullifiers: effect.nullifiers,
      notes: effect.noteHashes,
      oxideBindings: await decodeOxideBindings(
        effect.publicLogs,
        bridgeAddress,
      ),
    };
  }

  async isAncestor(candidate: Fr, descendant: Fr): Promise<boolean> {
    if (candidate.equals(descendant)) {
      return true;
    }
    const { node } = this.opts;
    let current = await node.getBlockByHash(new BlockHash(descendant));
    if (!current) {
      throw new Error(
        `cannot verify ancestry: no canonical block for descendant hash=${descendant.toString()}`,
      );
    }

    const target = candidate.toString();
    const seen = new Set<string>();
    while (current) {
      const hash = (await current.hash()).toString();
      if (hash === target) {
        return true;
      }
      if (seen.has(hash)) {
        throw new Error(
          `cannot verify ancestry: cycle detected while walking back from descendant hash=${descendant.toString()}`,
        );
      }
      seen.add(hash);
      current = await node.getBlockByArchive(current.header.lastArchive.root);
    }

    return false;
  }

  async hasNullifier(nullifier: Fr): Promise<boolean> {
    const witness = await this.opts.node.getNullifierMembershipWitness(
      "latest",
      nullifier,
    );
    return witness !== undefined;
  }
}
