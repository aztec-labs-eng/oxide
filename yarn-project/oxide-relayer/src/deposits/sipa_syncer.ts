import { EthAddress } from '@aztec/aztec.js/addresses';
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';
import { Buffer32 } from '@aztec/foundation/buffer';

import type { PublicClient } from 'viem';

import { type KnownSIPA, type L2LogCursor, LogCursorSources, type StateStore } from '../state/types.js';
import type { ResolverRegistryReader } from './resolver_registry.js';
import { predictSIPA } from './sipa.js';
import { fetchSipaBroadcastLogs } from './sipa_broadcaster_log.js';

export interface SIPASyncerDeps {
  node: AztecNode;
  publicClient: PublicClient;
  store: StateStore;
  resolverReader: ResolverRegistryReader;
  registry: EthAddress;
  sipaBroadcaster: AztecAddress;
  /** Configured rollup version of the SIPABroadcaster deployment; the log itself does not carry it. */
  rollupVersion: bigint;
  /** L2 network name keying the SIPABroadcaster cursor. */
  networkName: string;
}

/**
 * Reads the SIPA broadcast logs into the `KnownSIPA` table: decode, check the
 * deposit pool against in-scope resolvers, derive the SIPA address, upsert.
 */
export class SIPASyncer {
  constructor(private readonly deps: SIPASyncerDeps) {}

  /**
   * Process SIPA broadcast logs through the L2 head and advance the cursor to the proven tip.
   */
  async runOnce(): Promise<number> {
    const head = await this.deps.node.getBlockNumber();
    const cursor = await this.deps.store.getL2Cursor(this.cursorKey());
    const fromBlock = cursor ? Number(cursor.blockNumber) : 0;

    if (head <= fromBlock) {
      await this.advanceCursor(cursor ? cursor.blockNumber : 0n);
      return 0;
    }

    const provenBlock = await this.deps.node.getBlockNumber('proven');
    const referenceBlock = (await this.deps.node.getBlock(head))?.hash;
    if (!referenceBlock) {
      throw new Error(`L2 head ${head} not found`);
    }
    const logs = await fetchSipaBroadcastLogs(this.deps.node, {
      sipaBroadcaster: this.deps.sipaBroadcaster,
      fromBlock,
      toBlock: head,
      referenceBlock,
    });

    let discovered = 0;
    if (logs.length > 0) {
      const pools = await this.deps.resolverReader.inScopePools();
      const indexInTx = new Map<string, number>();
      for (const log of logs) {
        const { recipientHash, recoveryAddress, depositPool, depositFeeStore } = log;

        const match = pools.match(depositPool, depositFeeStore);
        if (!match.inScope) {
          continue;
        }

        const sipa = await predictSIPA(this.deps.publicClient, this.deps.registry, {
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
          sipaBroadcaster: this.deps.sipaBroadcaster,
          l2LogId: `${log.blockNumber}:${txHash}:${idx}`,
          resolver: match.resolver === undefined ? undefined : EthAddress.fromString(match.resolver),
          recipientHash: Buffer32.fromString(recipientHash.toString()),
          recoveryAddress,
          rollupVersion: this.deps.rollupVersion,
          depositPool,
          depositFeeStore,
          sipa: sipa,
        };
        await this.deps.store.upsertKnownSIPA(known);
        discovered++;
      }
    }

    await this.advanceCursor(BigInt(provenBlock));
    return discovered;
  }

  private cursorKey(): Pick<L2LogCursor, 'source' | 'networkName' | 'address'> {
    return {
      source: LogCursorSources.sipaBroadcaster,
      networkName: this.deps.networkName,
      address: this.deps.sipaBroadcaster,
    };
  }

  private async advanceCursor(blockNumber: bigint): Promise<void> {
    await this.deps.store.upsertL2Cursor({ ...this.cursorKey(), blockNumber, lastPolledAt: new Date() });
  }
}
