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
      for (const log of logs) {
        const { recipientCommitment, recoveryAddress, depositPool, depositFeeStore, resweepable } = log;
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
          recipientCommitment,
          recoveryAddress,
          rollupVersion: this.deps.rollupVersion,
          depositPool,
          depositFeeStore,
          resweepable,
        });

        const known: KnownSIPA = {
          registry: this.deps.registry,
          sipaBroadcaster: this.deps.sipaBroadcaster,
          l2LogId: `${log.blockNumber}:${txHash}:${log.logIndexWithinTx}`,
          resolver: match.resolver === undefined ? undefined : EthAddress.fromString(match.resolver),
          recipientCommitment: Buffer32.fromString(recipientCommitment.toString()),
          recoveryAddress,
          rollupVersion: this.deps.rollupVersion,
          depositPool,
          depositFeeStore,
          resweepable,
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
          resweepable,
          l2LogId: known.l2LogId,
        });
      }
    }

    // Clamp to head: `provenBlock` is fetched after `head` and can overtake it (chain progressed between the two
    // calls, or a load balancer routed them to differently-synced nodes). Logs were only fetched through `head`, so
    // committing past it would permanently skip the blocks in between.
    await this.advanceCursor(BigInt(Math.min(provenBlock, head)));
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
