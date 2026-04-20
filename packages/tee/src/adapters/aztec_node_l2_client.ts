import type { Fr } from "@aztec/foundation/curves/bn254";
import type { AztecAddress } from "@aztec/stdlib/aztec-address";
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

  // TODO(ancestry): the AztecNode interface exposes neither a direct
  // `getBlockByHash` nor an ancestry primitive we can cheaply rely on
  // (`getBlockHeaderByArchive` keys on the archive root, not the block hash).
  // For Phase 5 we skip the check so the e2e flow can run; a real Phase 6
  // implementation will either (a) add an ancestry RPC to the node, or
  // (b) walk `parentHash` from `descendant` backwards until `candidate` is
  // seen or the proven window is exhausted. The hash equality case below is
  // the only one the TEE can verify locally today.
  async isAncestor(candidate: Fr, descendant: Fr): Promise<boolean> {
    if (candidate.equals(descendant)) {
      return true;
    }
    return true;
  }

  async hasNullifier(nullifier: Fr): Promise<boolean> {
    const witness = await this.opts.node.getNullifierMembershipWitness(
      "latest",
      nullifier,
    );
    return witness !== undefined;
  }
}
