import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import { SipaIntent, readSIPAImplementation } from '@oxide/l1-contracts';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';
import type { CursorStore } from '@oxide/watcher-lib/cursor';
import { SqliteTransferEventStore, type TransferEventStore } from '@oxide/watcher-lib/event-store';
import { TransferIngester } from '@oxide/watcher-lib/ingester';
import {
  CompositeSipaScreener,
  OfacSdnList,
  SipaAddressScreener,
  SipaFunderScreener,
} from '@oxide/watcher-lib/sanctions';
import { SqliteOperationStore } from '@oxide/watcher-lib/sqlite_operation_store.js';

import path from 'node:path';
import { type Address, type PublicClient, createPublicClient, http } from 'viem';

import type { ResolverConfig } from './config.js';
import { createStore } from './create_store.js';
import { type RunningGateway, startGateway } from './gateway.js';
import { type RunningHealthServer, startHealthServer } from './health_server.js';
import { OperationMonitor } from './operation_monitor.js';
import { nodeL2Reader, readMonitoredDeployments, viemL1Reader } from './operation_monitor_io.js';
import { RedisRateLimiter } from './redis_rate_limiter.js';
import { requireIndexedFunders } from './require_indexed_funders.js';
import { type ResolverStore, isWatcherReady } from './resolver_store.js';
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
    private readonly sdn: OfacSdnList,
    private readonly rateLimiter?: RedisRateLimiter,
    private readonly operations?: { store: SqliteOperationStore; runner: RunningPromise },
  ) {}

  static async create(config: ResolverConfig, telemetry?: ResolverTelemetry): Promise<ResolverService> {
    if (config.mode === 'gateway') {
      throw new Error('gateway mode runs via gateway_runner, not ResolverService');
    }
    const { sipaBroadcaster, dataDir } = config;
    if (!sipaBroadcaster || !dataDir) {
      throw new Error(`${config.mode} mode requires the SIPA broadcaster config and a data dir`);
    }
    const sdn = await OfacSdnList.start(config.sdnUrl);
    const publicClient = createPublicClient({ transport: http(config.l1RpcUrl) });
    const store = await createStore(config);
    const transferStore = await SqliteTransferEventStore.open(path.join(dataDir, 'transfers.sqlite3'));
    const broadcaster = new SipaBroadcaster(sipaBroadcaster, {
      publicClient,
      sipaFactory: config.sipaFactoryAddress,
      depositSIPAImplementationFor: portal =>
        depositImplementation(publicClient, config.sipaFactoryAddress.toString(), portal),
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
    telemetry?.observeFeeJuice(() => broadcaster.feeJuiceBalance());
    telemetry?.observeSdnListAge(() => sdn.lastRefreshedAt);
    const operations = await startableOperationMonitor(config, { publicClient, node, dataDir, telemetry });

    try {
      await store.assertDepositTokensUnchanged(config.depositTokens);
      // Initialize scan cursor before handing out SIPAs to prevent undetected deposits.
      await watcher.initScanCursor();
      if (config.mode === 'watcher') {
        const health = await startHealthServer(config.httpHost, config.httpPort, async () =>
          isWatcherReady(await store.getWatcherHeartbeat(), config.pollIntervalMs),
        );
        return new ResolverService(store, transferStore, health, watcher, sdn, undefined, operations);
      }
      if (!config.redisUrl) {
        throw new Error('the CCIP gateway requires a shared rate-limiter store');
      }
      const rateLimiter = new RedisRateLimiter(config.requestsPerHour, config.redisUrl, undefined, config.dbSchema);
      const gateway = await startGateway(config, store, rateLimiter, publicClient, { telemetry });
      return new ResolverService(store, transferStore, gateway, watcher, sdn, rateLimiter, operations);
    } catch (err) {
      sdn.stop();
      await operations?.store.close();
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
    this.operations?.runner.start();
  }

  async stop(): Promise<void> {
    await this.operations?.runner.stop();
    await this.operations?.store.close();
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

/** Every minute: enough to see a new operation well before the node drops its tx, and cheap on the RPCs. */
const OPERATION_MONITOR_INTERVAL_MS = 60_000;

/**
 * The L1 operation monitor, when a manifest URL is configured. It runs in its own loop: a failed or slow cycle is
 * logged and retried on the next tick, and never delays the SIPA watcher.
 */
async function startableOperationMonitor(
  config: ResolverConfig,
  deps: {
    publicClient: PublicClient;
    node: ReturnType<typeof createNodeClient>;
    dataDir: string;
    telemetry?: ResolverTelemetry;
  },
): Promise<{ store: SqliteOperationStore; runner: RunningPromise } | undefined> {
  const log = createLogger('oxide:resolver:operation-monitor');
  const { manifestUrl } = config;
  if (!manifestUrl) {
    log.info('no manifest URL configured; the L1 operation monitor is off');
    return undefined;
  }
  const store = await SqliteOperationStore.open(path.join(deps.dataDir, 'operations.sqlite3')).catch(
    (error: unknown) => {
      log.error(`cannot open the L1 operation monitor store; the monitor is off: ${String(error)}`);
      return undefined;
    },
  );
  if (!store) {
    return undefined;
  }
  const monitor = new OperationMonitor({
    store,
    readDeployments: () => readMonitoredDeployments(manifestUrl),
    l2: nodeL2Reader(deps.node),
    l1: viemL1Reader(deps.publicClient),
    nowSeconds: () => Math.floor(Date.now() / 1000),
    telemetry: deps.telemetry,
    log,
  });
  deps.telemetry?.observeOperationMonitor();
  const runOnce = () =>
    monitor.runOnce().catch((error: unknown) => log.warn(`L1 operation monitor cycle failed: ${String(error)}`));
  return { store, runner: new RunningPromise(runOnce, log, OPERATION_MONITOR_INTERVAL_MS) };
}

/** The deposit implementation serving `portal`, memoized per process. The factory writes a portal's pointer once,
 *  so the cache can never go stale against it. A portal with none blessed yet has no address a sweep can reach, so
 *  this refuses rather than broadcasting against the zero address. */
const depositImplementations = new Map<string, EthAddress>();
async function depositImplementation(
  publicClient: PublicClient,
  sipaFactory: Address,
  portal: EthAddress,
): Promise<EthAddress> {
  const portalKey = portal.toString().toLowerCase() as Address;
  const key = `${sipaFactory}:${portalKey}`;
  const cached = depositImplementations.get(key);
  if (cached) {
    return cached;
  }
  const implementation = EthAddress.fromString(
    await readSIPAImplementation(publicClient, sipaFactory, portalKey, SipaIntent.Deposit),
  );
  if (implementation.isZero()) {
    throw new Error(`SIPAFactory ${sipaFactory} has no deposit implementation blessed for portal ${portalKey}`);
  }
  depositImplementations.set(key, implementation);
  return implementation;
}
