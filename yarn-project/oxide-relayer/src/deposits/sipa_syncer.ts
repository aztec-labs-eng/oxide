import { EthAddress } from '@aztec/aztec.js/addresses';
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';
import { Buffer32 } from '@aztec/foundation/buffer';
import { type Logger, createLogger } from '@aztec/foundation/log';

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
  logger?: Logger;
}

/**
 * Reads the SIPA broadcast logs into the `KnownSIPA` table: decode, check the
 * deposit pool against in-scope resolvers, derive the SIPA address, upsert.
 */
export class SIPASyncer {
  private readonly log: Logger;

  constructor(private readonly deps: SIPASyncerDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:sipa-syncer');
  }

  /**
   * Process SIPA broadcast logs above the committed block up to the L2 head, then advance the
   * cursor to the proven tip. The block cursor tracks the proven tip and `logOffset` the count of the tag's logs
   * at/below it, so paging resumes mid-history; the unproven tail is reprocessed each poll (idempotent). Returns how
   * many SIPAs were upserted.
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
    const { logs, logOffset } = await fetchSipaBroadcastLogs(this.deps.node, {
      sipaBroadcaster: this.deps.sipaBroadcaster,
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
        const { recipientHash, recoveryAddress, depositPool, depositFeeStore } = log;
        const txHash = log.txHash.toString();

        const match = pools.match(depositPool, depositFeeStore);
        if (!match.inScope) {
          this.log.debug('SIPA broadcast log out of resolver scope', {
            event: 'sipa_broadcast_out_of_scope',
            depositPool: depositPool.toString().toLowerCase(),
            depositFeeStore: depositFeeStore.toString().toLowerCase(),
            l2Block: log.blockNumber,
            l2TxHash: txHash,
          });
          continue;
        }

        const sipa = await predictSIPA(this.deps.publicClient, this.deps.registry, {
          recipientHash,
          recoveryAddress,
          rollupVersion: this.deps.rollupVersion,
          depositPool,
          depositFeeStore,
        });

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
        this.log.info('Discovered SIPA from L2 broadcast', {
          event: 'sipa_discovered',
          sipa: sipa.toString().toLowerCase(),
          depositPool: depositPool.toString().toLowerCase(),
          depositFeeStore: depositFeeStore.toString().toLowerCase(),
          recoveryAddress: recoveryAddress.toString().toLowerCase(),
          resolver: match.resolver === undefined ? undefined : match.resolver.toLowerCase(),
          rollupVersion: this.deps.rollupVersion.toString(),
          l2LogId: known.l2LogId,
        });
      }
    }

    await this.advanceCursor(BigInt(provenBlock), BigInt(logOffset));
    return discovered;
  }

  private cursorKey(): Pick<L2LogCursor, 'source' | 'networkName' | 'address'> {
    return {
      source: LogCursorSources.sipaBroadcaster,
      networkName: this.deps.networkName,
      address: this.deps.sipaBroadcaster,
    };
  }

  private async advanceCursor(blockNumber: bigint, logOffset: bigint): Promise<void> {
    await this.deps.store.upsertL2Cursor({ ...this.cursorKey(), blockNumber, logOffset, lastPolledAt: new Date() });
  }
}
