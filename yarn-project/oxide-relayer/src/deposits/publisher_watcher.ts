import type { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';

import type { PublicClient } from 'viem';

import { type KnownSipa, type L2LogCursor, LogCursorSources, type StateStore } from '../state/types.js';
import { fetchPublisherDepositLogs } from './private_logs.js';
import { decodeDepositCreationLog, isDepositCreationLog } from './publisher_log.js';
import type { ResolverRegistryReader } from './resolver_registry.js';
import { predictSipaAddress } from './sipa.js';

export interface DepositPublisherWatcherDeps {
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
 * Reads the Publisher's creation-args logs into the `KnownSipa` table: decode, check the
 * `(depositPool, subsidyManager)` tuple against in-scope resolvers, derive the SIPA address, upsert.
 */
export class DepositPublisherWatcher {
  constructor(private readonly deps: DepositPublisherWatcherDeps) {}

  /** Scan from the persisted cursor to the L2 head. Returns how many SIPAs were upserted. */
  async runOnce(): Promise<number> {
    const head = await this.deps.node.getBlockNumber();
    const cursor = await this.deps.store.getL2Cursor(this.cursorKey());
    const fromBlock = cursor ? Number(cursor.blockNumber) : 0;

    if (head <= fromBlock) {
      await this.advanceCursor(cursor ? cursor.blockNumber : 0n);
      return 0;
    }

    const referenceBlock = await (await this.deps.node.getBlockHeader(head))?.hash();
    const logs = await fetchPublisherDepositLogs(this.deps.node, {
      l2Publisher: this.deps.l2Publisher,
      fromBlock,
      toBlock: head,
      referenceBlock,
    });

    let discovered = 0;
    if (logs.length > 0) {
      const tuples = await this.deps.resolverReader.inScopeTuples();
      const indexInTx = new Map<string, number>();
      for (const log of logs) {
        if (!isDepositCreationLog(log.logData)) {
          continue;
        }
        const { recipientHash, recoveryAddress, depositPool, subsidyManager } = decodeDepositCreationLog(log.logData);

        const match = tuples.match(depositPool, subsidyManager);
        if (!match.inScope) {
          continue;
        }

        const sipa = await predictSipaAddress(this.deps.publicClient, this.deps.registry, {
          recipientHash,
          recoveryAddress,
          rollupVersion: this.deps.rollupVersion,
          depositPool,
          subsidyManager,
        });

        const txHash = log.txHash.toString();
        const idx = indexInTx.get(txHash) ?? 0;
        indexInTx.set(txHash, idx + 1);

        const known: KnownSipa = {
          registry: this.deps.registry.toString(),
          l2Publisher: this.deps.l2Publisher.toString(),
          l2LogId: `${log.blockNumber}:${txHash}:${idx}`,
          resolver: match.resolver,
          recipientHash: recipientHash.toString(),
          recoveryAddress: recoveryAddress.toString(),
          rollupVersion: this.deps.rollupVersion,
          depositPool: depositPool.toString(),
          subsidyManager: subsidyManager.toString(),
          depositAddress: sipa.toString(),
        };
        await this.deps.store.upsertKnownSipa(known);
        discovered++;
      }
    }

    await this.advanceCursor(BigInt(head));
    return discovered;
  }

  private cursorKey(): Pick<L2LogCursor, 'source' | 'networkName' | 'address'> {
    return { source: LogCursorSources.l2Publisher, networkName: this.deps.networkName, address: this.deps.l2Publisher };
  }

  private async advanceCursor(blockNumber: bigint): Promise<void> {
    await this.deps.store.upsertL2Cursor({ ...this.cursorKey(), blockNumber, lastPolledAt: new Date() });
  }
}
