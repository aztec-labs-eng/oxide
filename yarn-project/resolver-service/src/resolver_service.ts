import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { createLogger } from '@aztec/foundation/log';
import { TxHash, TxStatus } from '@aztec/stdlib/tx';

import { createPublicClient, http } from 'viem';

import type { ResolverConfig } from './config.js';
import { type RunningGateway, startGateway } from './gateway.js';
import { Pruner } from './pruner.js';
import { RateLimiter } from './rate_limiter.js';
import { ResolutionPublisher } from './resolution_publisher.js';
import { ResolverStore } from './resolver_store.js';
import { SIPAWatcher } from './sipa_watcher.js';

/**
 * A service that answers ENS-CCIP lookups with a fresh SIPA, then watches L1 for deposits into those addresses and
 * publishes the funded ones to L2.
 */
export class ResolverService {
  private constructor(
    private readonly store_: ResolverStore,
    private readonly gateway: RunningGateway,
    private readonly watcher: SIPAWatcher,
    private readonly pruner: Pruner,
  ) {}

  static async create(config: ResolverConfig): Promise<ResolverService> {
    // cacheTime: 0 so the watcher's back-to-back head reads never miss the block a deposit landed in.
    const publicClient = createPublicClient({ transport: http(config.l1RpcUrl), cacheTime: 0 });
    const store = await ResolverStore.open(config.dataDir);
    const publisher = new ResolutionPublisher(config.publisher);
    const node = createAztecNodeClient(config.publisher.aztecNodeUrl);

    const gateway = await startGateway(config, store, new RateLimiter(config.requestsPerHour), publicClient);
    const watcher = new SIPAWatcher({
      config,
      store,
      publicClient,
      publisher,
      log: createLogger('oxide:resolver:watcher'),
    });
    const pruner = new Pruner({
      store,
      publicClient,
      log: createLogger('oxide:resolver:pruner'),
      isFinalized: txHash => node.getTxReceipt(TxHash.fromString(txHash)).then(r => r.status === TxStatus.FINALIZED),
    });

    return new ResolverService(store, gateway, watcher, pruner);
  }

  /** Starts the watcher and pruner background loops; the gateway already listens after `create()`. */
  start(): void {
    this.watcher.start();
    this.pruner.start();
  }

  async stop(): Promise<void> {
    this.watcher.stop();
    this.pruner.stop();
    await this.gateway.close();
    await this.store_.close();
  }

  get gatewayPort(): number {
    return this.gateway.port;
  }

  // TODO(benesjan): drop this?
  get store(): ResolverStore {
    return this.store_;
  }
}
