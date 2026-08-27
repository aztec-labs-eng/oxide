import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';

import { readDepositSIPAImplementation } from '@oxide/l1-contracts';
import type { CursorStore } from '@oxide/watcher-lib/cursor';
import { SqliteTransferEventStore, type TransferEventStore } from '@oxide/watcher-lib/event-store';
import { TransferIngester } from '@oxide/watcher-lib/ingester';

import path from 'node:path';
import { createPublicClient, http } from 'viem';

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
 */
export class ResolverService {
  private constructor(
    private readonly store_: ResolverStore,
    private readonly transferStore_: TransferEventStore,
    private readonly listener: RunningGateway | RunningHealthServer,
    private readonly watcher: SIPAWatcher,
    private readonly rateLimiter?: RedisRateLimiter,
  ) {}

  static async create(config: ResolverConfig, telemetry?: ResolverTelemetry): Promise<ResolverService> {
    if (config.mode === 'gateway') {
      throw new Error('gateway mode runs via gateway_runner, not ResolverService');
    }
    if (!config.sipaBroadcaster || !config.dataDir) {
      throw new Error(`${config.mode} mode requires the SIPA broadcaster config and a data dir`);
    }
    const publicClient = createPublicClient({ transport: http(config.l1RpcUrl) });
    const depositSIPAImplementation = EthAddress.fromString(
      await readDepositSIPAImplementation(publicClient, config.accountRegistryAddress.toString()),
    );
    const store = await createStore(config);
    const transferStore = await SqliteTransferEventStore.open(path.join(config.dataDir, 'transfers.sqlite3'));
    const broadcaster = new SipaBroadcaster(config.sipaBroadcaster, depositSIPAImplementation);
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
      if (config.mode === 'watcher') {
        const health = await startHealthServer(config.httpHost, config.httpPort);
        return new ResolverService(store, transferStore, health, watcher);
      }
      if (!config.redisUrl) {
        throw new Error('the CCIP gateway requires a shared rate-limiter store');
      }
      const rateLimiter = new RedisRateLimiter(config.requestsPerHour, config.redisUrl);
      const gateway = await startGateway(config, store, rateLimiter, publicClient, { telemetry });
      return new ResolverService(store, transferStore, gateway, watcher, rateLimiter);
    } catch (err) {
      await transferStore.close();
      await store.close();
      throw err;
    }
  }

  /** Starts the watcher background loop; the gateway already listens after `create()`. */
  start(): void {
    this.watcher.start();
  }

  async stop(): Promise<void> {
    await this.watcher.stop();
    await this.listener.close();
    this.rateLimiter?.close();
    await this.transferStore_.close();
    await this.store_.close();
  }

  get gatewayPort(): number {
    return this.listener.port;
  }
}
