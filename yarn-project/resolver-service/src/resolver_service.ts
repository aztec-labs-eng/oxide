import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';

import { readSIPAImplementation } from '@oxide/l1-contracts';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';
import { redactedHttp } from '@oxide/oxide-lib/redacted_http.js';
import type { CursorStore } from '@oxide/watcher-lib/cursor';
import { SqliteTransferEventStore, type TransferEventStore } from '@oxide/watcher-lib/event-store';
import { TransferIngester } from '@oxide/watcher-lib/ingester';
import {
  CompositeSipaScreener,
  OfacSdnList,
  SipaAddressScreener,
  SipaFunderScreener,
} from '@oxide/watcher-lib/sanctions';

import path from 'node:path';
import { type Address, type PublicClient, createPublicClient } from 'viem';

import type { ResolverConfig } from './config.js';
import { createStore } from './create_store.js';
import { type RunningGateway, startGateway } from './gateway.js';
import { type RunningHealthServer, startHealthServer } from './health_server.js';
import { type MemoryRateLimiter, createRateLimiter } from './memory_rate_limiter.js';
import type { RedisRateLimiter } from './redis_rate_limiter.js';
import { readDepositSIPAFactory } from './registry_reads.js';
import { requireIndexedFunders } from './require_indexed_funders.js';
import { type ResolverStore, isWatcherReady } from './resolver_store.js';
import type { ResolverTelemetry } from './resolver_telemetry.js';
import { SipaBroadcaster } from './sipa_broadcaster.js';
import { ManifestSipaGenerations } from './sipa_generations.js';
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
    private readonly sdn: OfacSdnList,
    private readonly rateLimiter?: RedisRateLimiter | MemoryRateLimiter,
  ) {}

  static async create(config: ResolverConfig, telemetry?: ResolverTelemetry): Promise<ResolverService> {
    if (config.mode === 'gateway') {
      throw new Error('gateway mode runs via gateway_runner, not ResolverService');
    }
    const { sipaBroadcaster, dataDir } = config;
    if (!sipaBroadcaster || !dataDir) {
      throw new Error(`${config.mode} mode requires the SIPA broadcaster config and a data dir`);
    }
    const publicClient = createPublicClient({ transport: redactedHttp(config.l1RpcUrl) });
    const depositSIPAFactory = await readDepositSIPAFactory(publicClient, config.resolverAddress.toString() as Address);
    const sdn = await OfacSdnList.start(config.sdnUrl);
    const store = await createStore(config);
    const transferStore = await SqliteTransferEventStore.open(path.join(dataDir, 'transfers.sqlite3'));
    const manifest = sipaBroadcaster.deploymentManifestUrl
      ? new ManifestSipaGenerations(sipaBroadcaster.deploymentManifestUrl)
      : undefined;
    const broadcaster = new SipaBroadcaster(sipaBroadcaster, {
      publicClient,
      depositSIPAFactory: EthAddress.fromString(depositSIPAFactory),
      depositSIPAImplementationFor: () => depositImplementation(publicClient, depositSIPAFactory),
      manifestGenerations: manifest && ((chainId, refresh) => manifest.get(chainId, refresh)),
    });
    const node = createNodeClient({ url: sipaBroadcaster.aztecNodeUrl, apiKey: sipaBroadcaster.aztecNodeApiKey });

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
      sipaScreener: new CompositeSipaScreener([
        new SipaAddressScreener(sdn),
        new SipaFunderScreener(sdn, requireIndexedFunders(transferStore, config.depositTokens)),
      ]),
      telemetry,
      log: createLogger('oxide:resolver:watcher'),
    });
    // Store-backed gauges live on the watcher process; the gateway fleet's single-connection pools
    // must not spend their capacity on periodic counts.
    telemetry?.observeResolutions(() => store.countResolutionsByState());
    telemetry?.observeOldestFunded(() => store.getOldestFundedAt());
    telemetry?.observeFeeJuice(() => broadcaster.feeJuiceBalance());
    telemetry?.observeSdnListAge(() => sdn.lastRefreshedAt);

    try {
      const added = await store.pinDepositTokens(config.depositTokens);
      if (added.length > 0) {
        // The transfer index holds no transfer of these tokens below the scan cursor.
        createLogger('oxide:resolver:service').warn(
          `deposit tokens added: ${added.join(', ')}; they are indexed from the scan cursor on`,
        );
      }
      // Initialize scan cursor before handing out SIPAs to prevent undetected deposits.
      await watcher.initScanCursor();
      if (config.mode === 'watcher') {
        const health = await startHealthServer(config.httpHost, config.httpPort, async () =>
          isWatcherReady(await store.getWatcherHeartbeat(), config.pollIntervalMs),
        );
        return new ResolverService(store, transferStore, health, watcher, sdn);
      }
      if (!config.redisUrl) {
        throw new Error('the CCIP gateway requires a shared rate-limiter store');
      }
      const rateLimiter = await createRateLimiter(config.requestsPerHour, config.redisUrl, config.dbSchema);
      const gateway = await startGateway(config, store, rateLimiter, publicClient, depositSIPAFactory, { telemetry });
      return new ResolverService(store, transferStore, gateway, watcher, sdn, rateLimiter);
    } catch (err) {
      sdn.stop();
      await transferStore.close();
      await store.close();
      throw err;
    }
  }

  /**
   * Runs the watcher's first poll and starts its background loop. The gateway has listened since `create()`, but it
   * refuses to resolve until that first poll writes the heartbeat, so this is what makes the service live.
   */
  async start(): Promise<void> {
    await this.watcher.start();
  }

  async stop(): Promise<void> {
    await this.watcher.stop();
    this.sdn.stop();
    await this.listener.close();
    this.rateLimiter?.close();
    await this.transferStore_.close();
    await this.store_.close();
  }

  get gatewayPort(): number {
    return this.listener.port;
  }
}

/** The implementation that the deposit factory deployed. The factory never changes it, but a failed read is tried
 *  again on the next sweep, so it is read each time. */
async function depositImplementation(publicClient: PublicClient, sipaFactory: Address): Promise<EthAddress> {
  const implementation = EthAddress.fromString(await readSIPAImplementation(publicClient, sipaFactory));
  if (implementation.isZero()) {
    throw new Error(`deposit SIPA factory ${sipaFactory} has no implementation`);
  }
  return implementation;
}
