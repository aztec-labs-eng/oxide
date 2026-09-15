import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { BlockNumber } from '@aztec/foundation/branded-types';
import { sleep } from '@aztec/foundation/sleep';
import type { BlockHash } from '@aztec/stdlib/block';

/**
 * The L2 reads the fleet admission gate needs. `getBlock('checkpointed')` is the last block of the
 * newest checkpoint the node has read from L1; `getBlock(number)` is the block the node currently
 * holds at that height; `getPublicStorageAt` reads the token's public `approved_signers` map at a
 * block hash or at `latest`.
 */
export interface CheckpointedBlock {
  number: BlockNumber;
  hash: BlockHash;
}

export interface SignerApprovalNode {
  getBlock(param: 'checkpointed' | BlockNumber): Promise<CheckpointedBlock | undefined>;
  getPublicStorageAt(block: 'latest' | BlockHash, contract: AztecAddress, slot: Fr): Promise<Fr>;
}

export interface ConsumeReceipt {
  txHash: { toString(): string };
  status: string;
  error?: string;
  hasExecutionSucceeded(): boolean;
}

export interface SignerApprovalWaitOpts {
  timeoutMs: number;
  pollMs: number;
}

const APPROVED = new Fr(1);

/**
 * Make the token's `approved_signers` entry at `slot` read 1 in a checkpointed block that a later
 * checkpointed block still builds on, or throw.
 *
 * A consume receipt alone is not durable: the node reports a tx at `checkpointed` depth as soon as
 * its checkpoint appears on L1, and a shallow L1 reorg can remove that checkpoint and drop the tx
 * (prod v3, 2026-09-14). The gate therefore reads the slot at the hash of the checkpointed tip,
 * remembers the first tip that reads 1, and returns only once a later checkpointed tip also reads
 * 1 while the remembered block is still the node's block at its height. A block replaced at the
 * same height restarts the wait. Accepted risks: an L1 reorg deeper than the two checkpoints, a
 * `CheckpointInvalidated`, or a proof-expiry prune after the gate passed.
 *
 * `consume` runs only when `latest` still reads 0; its receipt must report a successful execution.
 */
export async function ensureSignerApproved(
  node: SignerApprovalNode,
  token: AztecAddress,
  slot: Fr,
  consume: () => Promise<{ receipt: ConsumeReceipt }>,
  opts: SignerApprovalWaitOpts,
): Promise<void> {
  const latest = await node.getPublicStorageAt('latest', token, slot);
  if (latest.equals(APPROVED)) {
    console.log('Signer already approved on L2 at latest; skipping the consume.');
  } else {
    const { receipt } = await consume();
    if (!receipt.hasExecutionSucceeded()) {
      throw new Error(
        `consume_signer_registration ${receipt.txHash.toString()} did not succeed: status=${receipt.status}` +
          (receipt.error ? ` (${receipt.error})` : ''),
      );
    }
    console.log(`  consume tx: ${receipt.txHash.toString()}`);
  }

  const deadline = Date.now() + opts.timeoutMs;
  let approvedAt: CheckpointedBlock | undefined;
  for (;;) {
    const tip = await node.getBlock('checkpointed');
    if (tip) {
      const value = await node.getPublicStorageAt(tip.hash, token, slot);
      if (!value.equals(APPROVED)) {
        approvedAt = undefined;
      } else if (!approvedAt) {
        approvedAt = tip;
      } else if (tip.number > approvedAt.number) {
        const canonical = await node.getBlock(approvedAt.number);
        if (canonical && canonical.hash.equals(approvedAt.hash)) {
          console.log(
            `  approved_signers slot ${slot.toString()} reads 1 at checkpointed block ${approvedAt.number} ` +
              `and at its successor ${tip.number}.`,
          );
          return;
        }
        approvedAt = tip;
      }
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(
        `approved_signers slot ${slot.toString()} did not read 1 in two consecutive checkpointed blocks within ` +
          `${opts.timeoutMs}ms (checkpointed tip ${tip?.number ?? 'unknown'}); refusing to admit the enclave.`,
      );
    }
    await sleep(Math.min(opts.pollMs, remainingMs));
  }
}
