import type { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { ViemPublicClient } from '@aztec/ethereum/types';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import { TEEPortalContract } from '@oxide/l1-contracts';

import type { ResolverScope } from '../cli/config.js';
import type { StateStore } from '../state/types.js';
import { l1ChainIdToName, l2NetworkName } from './clients.js';
import { DepositSyncer } from './deposit_syncer.js';
import { ResolverRegistryReader } from './resolver_registry.js';
import { SipaSyncer } from './sipa_syncer.js';

const DEFAULT_POLL_INTERVAL_MS = 10_000;

export interface DepositRelayerConfig {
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
 * Deposit-mode poll loop: sync known SIPAs from Publisher logs, sync pending sweep targets from balances and
 * transfers, then (when wired) drive submission.
 */
export class DepositRelayer {
  private readonly runningPromise: RunningPromise;

  private constructor(
    private readonly sipaSyncer: SipaSyncer,
    private readonly depositSyncer: DepositSyncer,
    private readonly log: Logger,
    pollIntervalMs: number,
  ) {
    this.runningPromise = new RunningPromise(() => this.pollOnce(), this.log, pollIntervalMs);
  }

  static async create(config: DepositRelayerConfig): Promise<DepositRelayer> {
    const log = config.logger ?? createLogger('oxide-relayer:deposit-relayer');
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

    const sipaSyncer = new SipaSyncer({
      node: config.node,
      publicClient: config.publicClient,
      store: config.store,
      resolverReader,
      registry: config.registry,
      l2Publisher: config.l2Publisher,
      rollupVersion: config.rollupVersion,
      networkName: l2Net,
    });

    const depositSyncer = new DepositSyncer({
      publicClient: config.publicClient,
      store: config.store,
      token,
      chainId: config.chainId,
      networkName: l1Net,
    });

    const pollIntervalMs = config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    return new DepositRelayer(sipaSyncer, depositSyncer, log, pollIntervalMs);
  }

  public start(): void {
    if (!this.runningPromise.isRunning()) {
      this.log.info(`Starting deposit relayer`);
      this.runningPromise.start();
    }
  }

  public async stop(): Promise<void> {
    if (this.runningPromise.isRunning()) {
      this.log.verbose(`Stopping deposit relayer`);
      await this.runningPromise.stop();
      this.log.info(`Stopped deposit relayer`);
    }
  }

  public isRunning(): boolean {
    return this.runningPromise.isRunning();
  }

  private async pollOnce(): Promise<void> {
    await this.sipaSyncer.runOnce();
    await this.depositSyncer.runOnce();
  }
}
