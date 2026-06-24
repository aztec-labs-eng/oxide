import type { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { ViemPublicClient } from '@aztec/ethereum/types';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import { TEEPortalContract } from '@oxide/l1-contracts';

import type { ResolverScope } from '../cli/config.js';
import type { StateStore } from '../state/types.js';
import { l1ChainIdToName, l2NetworkName } from './clients.js';
import { DepositPublisherWatcher } from './publisher_watcher.js';
import { ResolverRegistryReader } from './resolver_registry.js';
import { SipaTransferWatcher } from './transfer_watcher.js';

const DEFAULT_POLL_INTERVAL_MS = 10_000;

export interface DepositWatchersConfig {
  node: AztecNode;
  publicClient: ViemPublicClient;
  store: StateStore;
  registry: EthAddress;
  l2Publisher: AztecAddress;
  portal: EthAddress;
  rollupVersion: bigint;
  chainId: bigint;
  resolverScope: ResolverScope;
  resolverAllowlist: EthAddress[];
  pollIntervalMs?: number;
  logger?: Logger;
}

/**
 * Poll loop for deposit discovery: read Publisher logs into `KnownSipa`, then discover sweepable SIPA/token targets
 * from balances and new transfer logs. Read-only until submission is wired.
 */
export class DepositWatchers {
  private readonly runningPromise: RunningPromise;

  private constructor(
    private readonly publisherWatcher: DepositPublisherWatcher,
    private readonly transferWatcher: SipaTransferWatcher,
    private readonly log: Logger,
    pollIntervalMs: number,
  ) {
    this.runningPromise = new RunningPromise(() => this.pollOnce(), this.log, pollIntervalMs);
  }

  static async create(config: DepositWatchersConfig): Promise<DepositWatchers> {
    const log = config.logger ?? createLogger('oxide-relayer:deposit-watchers');
    const l1Net = l1ChainIdToName(config.chainId);
    const l2Net = l2NetworkName(config.rollupVersion);

    const portal = new TEEPortalContract(config.publicClient, config.portal);
    const token = await portal.getUnderlying();

    let resolverReader: ResolverRegistryReader;
    if (config.resolverScope === 'allowlist') {
      resolverReader = new ResolverRegistryReader({
        publicClient: config.publicClient,
        registry: config.registry,
        scope: 'allowlist',
        allowlist: config.resolverAllowlist,
      });
    } else {
      resolverReader = new ResolverRegistryReader({
        publicClient: config.publicClient,
        registry: config.registry,
        scope: 'all',
        store: config.store,
        networkName: l1Net,
      });
    }

    const publisherWatcher = new DepositPublisherWatcher({
      node: config.node,
      publicClient: config.publicClient,
      store: config.store,
      resolverReader,
      registry: config.registry,
      l2Publisher: config.l2Publisher,
      rollupVersion: config.rollupVersion,
      networkName: l2Net,
    });

    const transferWatcher = new SipaTransferWatcher({
      publicClient: config.publicClient,
      store: config.store,
      token,
      chainId: config.chainId,
      networkName: l1Net,
    });

    const pollIntervalMs = config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    return new DepositWatchers(publisherWatcher, transferWatcher, log, pollIntervalMs);
  }

  public start(): void {
    if (!this.runningPromise.isRunning()) {
      this.log.info(`Starting deposit watchers`);
      this.runningPromise.start();
    }
  }

  public async stop(): Promise<void> {
    if (this.runningPromise.isRunning()) {
      this.log.verbose(`Stopping deposit watchers`);
      await this.runningPromise.stop();
      this.log.info(`Stopped deposit watchers`);
    }
  }

  public isRunning(): boolean {
    return this.runningPromise.isRunning();
  }

  private async pollOnce(): Promise<void> {
    await this.publisherWatcher.runOnce();
    await this.transferWatcher.runOnce();
  }
}
