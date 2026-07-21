import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { createLogger } from '@aztec/foundation/log';

import type { CursorStore } from '@oxide/watcher-lib/reorg_cursor.js';
import { SqliteTransferEventStore } from '@oxide/watcher-lib/sqlite_transfer_event_store.js';
import type { TransferEventStore } from '@oxide/watcher-lib/transfer_event_store.js';
import { TransferIngester } from '@oxide/watcher-lib/transfer_ingester.js';

import path from 'node:path';
import { createPublicClient, http } from 'viem';

import type { ResolverConfig } from './config.js';
import { type RunningGateway, startGateway } from './gateway.js';
import { RateLimiter } from './rate_limiter.js';
import { ResolverStore } from './resolver_store.js';
import { SipaBroadcaster } from './sipa_broadcaster.js';
import { SIPAWatcher } from './sipa_watcher.js';

/**
 * A service that answers ENS-CCIP lookups with a fresh SIPA, then watches L1 for deposits into those addresses and
 * broadcasts the funded ones to L2.
 */
export class ResolverService {
  private constructor(
    private readonly store_: ResolverStore,
    private readonly transferStore_: TransferEventStore,
    private readonly gateway: RunningGateway,
    private readonly watcher: SIPAWatcher,
  ) {}

  static async create(config: ResolverConfig): Promise<ResolverService> {
    const publicClient = createPublicClient({ transport: http(config.l1RpcUrl) });
    const store = await ResolverStore.open(config.dataDir);
    const transferStore = await SqliteTransferEventStore.open(path.join(config.dataDir, 'transfers.sqlite3'));
    const broadcaster = new SipaBroadcaster(config.sipaBroadcaster);
    const node = createAztecNodeClient(config.sipaBroadcaster.aztecNodeUrl);

    // The watcher's scan cursor is the same LMDB singleton it always was; watcher-lib just owns the reorg logic now.
    const cursorStore: CursorStore = {
      get: () => store.getLastScannedBlock(),
      set: ref => store.setLastScannedBlock(ref.block, ref.hash),
    };
    const transferIngester = new TransferIngester({
      publicClient,
      cursorStore,
      tokens: config.depositTokens,
      window: config.logScanWindow,
      onEvents: events => transferStore.insert(events),
      onReorg: block => transferStore.deleteFromBlock(block),
    });

    const gateway = await startGateway(config, store, new RateLimiter(config.requestsPerHour), publicClient);
    const watcher = new SIPAWatcher({
      config,
      store,
      publicClient,
      broadcaster,
      transferStore,
      transferIngester,
      getTxStatus: txHash => node.getTxReceipt(txHash).then(r => r.status),
      log: createLogger('oxide:resolver:watcher'),
    });

    return new ResolverService(store, transferStore, gateway, watcher);
  }

  /** Starts the watcher background loop; the gateway already listens after `create()`. */
  start(): void {
    this.watcher.start();
  }

  async stop(): Promise<void> {
    await this.watcher.stop();
    await this.gateway.close();
    await this.transferStore_.close();
    await this.store_.close();
  }

  get gatewayPort(): number {
    return this.gateway.port;
  }
}
