import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { createLogger } from '@aztec/foundation/log';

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
    private readonly gateway: RunningGateway,
    private readonly watcher: SIPAWatcher,
  ) {}

  static async create(config: ResolverConfig): Promise<ResolverService> {
    const publicClient = createPublicClient({ transport: http(config.l1RpcUrl) });
    const store = await ResolverStore.open(config.dataDir);
    const broadcaster = new SipaBroadcaster(config.sipaBroadcaster);
    const node = createAztecNodeClient(config.sipaBroadcaster.aztecNodeUrl);

    const watcher = new SIPAWatcher({
      config,
      store,
      publicClient,
      broadcaster,
      getTxStatus: txHash => node.getTxReceipt(txHash).then(r => r.status),
      log: createLogger('oxide:resolver:watcher'),
    });

    try {
      await store.assertDepositTokensUnchanged(config.depositTokens);
      // Initialize scan cursor before handing out SIPAs to prevent undetected deposits.
      await watcher.initScanCursor();
      const gateway = await startGateway(config, store, new RateLimiter(config.requestsPerHour), publicClient);
      return new ResolverService(store, gateway, watcher);
    } catch (err) {
      await store.close();
      throw err;
    }
  }

  /** Starts the watcher background loop; the gateway already listens after `create()`. */
  start(): void {
    this.watcher.start();
  }

  async stop(): Promise<void> {
    this.watcher.stop();
    await this.gateway.close();
    await this.store_.close();
  }

  get gatewayPort(): number {
    return this.gateway.port;
  }
}
