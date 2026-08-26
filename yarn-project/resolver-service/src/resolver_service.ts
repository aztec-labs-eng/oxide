import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { createLogger } from '@aztec/foundation/log';

import type { CursorStore } from '@oxide/watcher-lib/cursor';
import { SqliteTransferEventStore, type TransferEventStore } from '@oxide/watcher-lib/event-store';
import { TransferIngester } from '@oxide/watcher-lib/ingester';

import path from 'node:path';
import { type PublicClient, createPublicClient, http } from 'viem';

import type { ResolverConfig } from './config.js';
import { createStore } from './create_store.js';
import { type RunningGateway, startGateway } from './gateway.js';
import { type RunningHealthServer, startHealthServer } from './health_server.js';
import { RedisRateLimiter } from './redis_rate_limiter.js';
import type { ResolverStore } from './resolver_store.js';
import type { ResolverTelemetry } from './resolver_telemetry.js';
import { SipaBroadcaster } from './sipa_broadcaster.js';
import { SIPAWatcher } from './sipa_watcher.js';

/**
 * A service that answers ENS-CCIP lookups with a fresh SIPA, then watches L1 for deposits into those addresses and
 * broadcasts the funded ones to L2. In `watcher` mode the gateway half is left to the separate gateway fleet: no CCIP
 * listener, just a /health endpoint for the host staging's gate.
 *
 * `create` builds and validates everything but opens no port; `start` lands the watcher's first poll and only then
 * opens the listener, so a port that accepts connections belongs to a service that can serve.
 */
export class ResolverService {
  private listener?: RunningGateway | RunningHealthServer;
  private rateLimiter?: RedisRateLimiter;

  private constructor(
    private readonly config: ResolverConfig,
    private readonly store_: ResolverStore,
    private readonly transferStore_: TransferEventStore,
    private readonly watcher: SIPAWatcher,
    private readonly publicClient: PublicClient,
    private readonly telemetry?: ResolverTelemetry,
  ) {}

  static async create(config: ResolverConfig, telemetry?: ResolverTelemetry): Promise<ResolverService> {
    if (config.mode === 'gateway') {
      throw new Error('gateway mode runs via gateway_runner, not ResolverService');
    }
    if (!config.sipaBroadcaster || !config.dataDir) {
      throw new Error(`${config.mode} mode requires the SIPA broadcaster config and a data dir`);
    }
    if (config.mode !== 'watcher' && !config.redisUrl) {
      throw new Error('the CCIP gateway requires a shared rate-limiter store');
    }
    const publicClient = createPublicClient({ transport: http(config.l1RpcUrl) });
    const store = await createStore(config);
    const transferStore = await SqliteTransferEventStore.open(path.join(config.dataDir, 'transfers.sqlite3'));
    const broadcaster = new SipaBroadcaster(config.sipaBroadcaster);
    const node = createAztecNodeClient(config.sipaBroadcaster.aztecNodeUrl);

    const cursorStore: CursorStore = {
      get: () => store.getLastScannedBlock(),
      set: ref => store.setLastScannedBlock(ref.block, ref.hash),
    };
    const transferIngester = new TransferIngester({
      publicClient,
      cursorStore,
      tokens: config.depositTokens,
      window: config.logScanWindow,
      // `initScanCursor` seeds the cursor before the gateway starts; a missing cursor afterwards means lost state, and
      // starting near the tip could skip deposits into already-issued SIPAs.
      requireCursor: true,
      onEvents: events => transferStore.insert(events),
      onReorg: block => transferStore.deleteFromBlock(block),
    });

    const watcher = new SIPAWatcher({
      config,
      store,
      publicClient,
      broadcaster,
      transferStore,
      transferIngester,
      getTxStatus: txHash => node.getTxReceipt(txHash).then(r => r.status),
      telemetry,
      log: createLogger('oxide:resolver:watcher'),
    });
    // Store-backed gauges live on the watcher process; the gateway fleet's single-connection pools
    // must not spend their capacity on periodic counts.
    telemetry?.observeResolutions(() => store.countResolutionsByState());
    telemetry?.observeFeeJuice(() => broadcaster.feeJuiceBalance());

    try {
      await store.assertDepositTokensUnchanged(config.depositTokens);
      // Initialize scan cursor before handing out SIPAs to prevent undetected deposits.
      await watcher.initScanCursor();
      return new ResolverService(config, store, transferStore, watcher, publicClient, telemetry);
    } catch (err) {
      await transferStore.close();
      await store.close();
      throw err;
    }
  }

  /**
   * Lands the watcher's first poll, starts its background loop, and then opens the listener: the CCIP gateway, or
   * only the /health endpoint in `watcher` mode. Deposits are scanned up to the L1 tip before the port opens.
   */
  async start(): Promise<void> {
    if (this.listener) {
      return;
    }
    await this.watcher.start();
    if (this.config.mode === 'watcher') {
      this.listener = await startHealthServer(this.config.httpHost, this.config.httpPort);
      return;
    }
    // `create` rejected a config without a redisUrl in this mode.
    this.rateLimiter = new RedisRateLimiter(this.config.requestsPerHour, this.config.redisUrl!);
    this.listener = await startGateway(this.config, this.store_, this.rateLimiter, this.publicClient, {
      telemetry: this.telemetry,
    });
  }

  async stop(): Promise<void> {
    await this.watcher.stop();
    await this.listener?.close();
    this.listener = undefined;
    this.rateLimiter?.close();
    this.rateLimiter = undefined;
    await this.transferStore_.close();
    await this.store_.close();
  }

  get gatewayPort(): number {
    if (!this.listener) {
      throw new Error('the service listens only after start()');
    }
    return this.listener.port;
  }
}
