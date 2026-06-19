import type { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { ViemPublicClient } from '@aztec/ethereum/types';

import { TEEPortalContract } from '@oxide/l1-contracts';

import type { ResolverScope } from '../cli/config.js';
import type { StateStore } from '../state/types.js';
import { l1NetworkName, l2NetworkName } from './clients.js';
import { DepositPublisherWatcher } from './publisher_watcher.js';
import { ResolverRegistryReader } from './resolver_registry.js';
import { SipaTransferWatcher } from './transfer_watcher.js';

const DEFAULT_POLL_INTERVAL_MS = 10_000;

export interface RunDepositWatchersConfig {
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
  signal: AbortSignal;
  logger?: (message: string) => void;
}

/**
 * Poll loop for the deposit watchers: read Publisher logs into `KnownSipa`, then scan the underlying
 * token's transfers into `PendingSipaSweep`. Read-only; runs until `signal` aborts.
 */
export async function runDepositWatchers(config: RunDepositWatchersConfig): Promise<void> {
  const l1Net = l1NetworkName(config.chainId);
  const l2Net = l2NetworkName(config.rollupVersion);

  const portal = new TEEPortalContract(config.publicClient, config.portal);
  const token = await portal.getUnderlying();

  const resolverReader = new ResolverRegistryReader({
    publicClient: config.publicClient,
    registry: config.registry,
    scope: config.resolverScope,
    allowlist: config.resolverAllowlist,
    store: config.store,
    networkName: l1Net,
  });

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

  const interval = config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  while (!config.signal.aborted) {
    try {
      await publisherWatcher.runOnce();
      await transferWatcher.runOnce();
    } catch (err: unknown) {
      config.logger?.(`deposit watcher poll failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    await sleep(interval, config.signal);
  }
}

/** Resolve after `ms`, or immediately when `signal` aborts, so shutdown is not delayed by the poll gap. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise(resolve => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}
