import { EthAddress } from '@aztec/aztec.js/addresses';
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';
import { Buffer32 } from '@aztec/foundation/buffer';

import type { PublicClient } from 'viem';

import { type KnownSIPA, type L2LogCursor, LogCursorSources, type StateStore } from '../state/types.js';
import { decodeDepositCreationLog, fetchPublisherDepositLogs, isDepositCreationLog } from './publisher_log.js';
import type { ResolverRegistryReader } from './resolver_registry.js';
import { predictSIPAAddress } from './sipa.js';

export interface SIPASyncerDeps {
  node: AztecNode;
  publicClient: PublicClient;
  store: StateStore;
  resolverReader: ResolverRegistryReader;
  registry: EthAddress;
  l2Publisher: AztecAddress;
  /** Configured rollup version of the Publisher deployment; the log itself does not carry it. */
  rollupVersion: bigint;
  /** L2 network name keying the publisher cursor. */
  networkName: string;
}

/**
 * Reads the Publisher's creation-args logs into the `KnownSIPA` table: decode, check the
 * deposit pool against in-scope resolvers, derive the SIPA address, upsert.
 */
export class SIPASyncer {
  constructor(private readonly deps: SIPASyncerDeps) {}

  /**
   * Process the Publisher's creation-args logs above the committed block up to the L2 head, then advance the cursor to
   * the proven tip. The block cursor tracks the proven tip and `logOffset` the count of the tag's logs at/below it, so
   * paging resumes mid-history; the unproven tail is reprocessed each poll (idempotent). Returns how many SIPAs were
   * upserted.
   */
  async runOnce(): Promise<number> {
    const head = await this.deps.node.getBlockNumber();
    const cursor = await this.deps.store.getL2Cursor(this.cursorKey());
    const fromBlock = cursor ? Number(cursor.blockNumber) : 0;
    const fromLogOffset = cursor?.logOffset ? Number(cursor.logOffset) : 0;

    if (head <= fromBlock) {
      await this.advanceCursor(cursor ? cursor.blockNumber : 0n, cursor?.logOffset ?? 0n);
      return 0;
    }

    const provenBlock = await this.deps.node.getProvenBlockNumber();
    const referenceBlock = await (await this.deps.node.getBlockHeader(head))?.hash();
    const { logs, logOffset } = await fetchPublisherDepositLogs(this.deps.node, {
      l2Publisher: this.deps.l2Publisher,
      fromBlock,
      provenBlock,
      fromLogOffset,
      referenceBlock,
    });

    let discovered = 0;
    if (logs.length > 0) {
      const pools = await this.deps.resolverReader.inScopePools();
      const indexInTx = new Map<string, number>();
      for (const log of logs) {
        if (!isDepositCreationLog(log.logData)) {
          continue;
        }
        const { recipientHash, recoveryAddress, depositPool, depositFeeStore } = decodeDepositCreationLog(log.logData);

        const match = pools.match(depositPool, depositFeeStore);
        if (!match.inScope) {
          continue;
        }

        const sipa = await predictSIPAAddress(this.deps.publicClient, this.deps.registry, {
          recipientHash,
          recoveryAddress,
          rollupVersion: this.deps.rollupVersion,
          depositPool,
          depositFeeStore,
        });

        const txHash = log.txHash.toString();
        const idx = indexInTx.get(txHash) ?? 0;
        indexInTx.set(txHash, idx + 1);

        const known: KnownSIPA = {
          registry: this.deps.registry,
          l2Publisher: this.deps.l2Publisher,
          l2LogId: `${log.blockNumber}:${txHash}:${idx}`,
          resolver: match.resolver === undefined ? undefined : EthAddress.fromString(match.resolver),
          recipientHash: Buffer32.fromString(recipientHash.toString()),
          recoveryAddress,
          rollupVersion: this.deps.rollupVersion,
          depositPool,
          depositFeeStore,
          depositAddress: sipa,
        };
        await this.deps.store.upsertKnownSIPA(known);
        discovered++;
      }
    }

    await this.advanceCursor(BigInt(provenBlock), BigInt(logOffset));
    return discovered;
  }

  private cursorKey(): Pick<L2LogCursor, 'source' | 'networkName' | 'address'> {
    return { source: LogCursorSources.l2Publisher, networkName: this.deps.networkName, address: this.deps.l2Publisher };
  }

  private async advanceCursor(blockNumber: bigint, logOffset: bigint): Promise<void> {
    await this.deps.store.upsertL2Cursor({ ...this.cursorKey(), blockNumber, logOffset, lastPolledAt: new Date() });
  }
}
