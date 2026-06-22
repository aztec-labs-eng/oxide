import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { EthAddress } from '@aztec/foundation/eth-address';

import type { RunConfig } from './cli/config.js';
import { type EnvRegistryPublicConfig, resolveEnvRegistry } from './config/env_registry.js';
import { buildDepositL1 } from './deposits/clients.js';
import { runDepositWatchers } from './deposits/watcher.js';
import { loadSigner } from './signers/index.js';
import { openSqliteStateStore } from './state/sqlite_store.js';
import type { StateStore } from './state/types.js';

/**
 * Bootstrap the long-running relayer process.
 */
export async function runRelayer(config: RunConfig): Promise<void> {
  const registry = await resolveEnvRegistry({
    envRegistryUrl: config.envRegistryUrl,
    version: config.version,
    modes: config.modes,
  });

  const state = await openSqliteStateStore(config.state.sqlitePath);
  try {
    const signer = config.disableSubmission ? undefined : await loadSigner(config.signer);
    console.log(
      [
        `oxide-relayer starting version=${registry.selectedVersion}`,
        `modes=${config.modes.join(',')}`,
        `portal=${registry.publicConfig.portal}`,
        `rollupVersion=${registry.publicConfig.rollupVersion}`,
        `aztecNodeUrl=${config.aztecNodeUrl}`,
        `enclaveUrl=${registry.publicConfig.enclaveUrl ?? '(none)'}`,
        `state=${config.state.sqlitePath}`,
        signer ? `signer=${signer.backend}:${signer.address}` : 'signer=disabled',
        `submission=${config.disableSubmission ? 'disabled' : 'enabled'}`,
      ].join(' '),
    );

    if (config.disableSubmission) {
      console.log('submission kill switch is active; relayer will not sign or broadcast L1 transactions.');
    }

    const watchers = new AbortController();
    const deposits = config.modes.includes('deposits')
      ? await startDepositWatchers(config, registry.publicConfig, state, watchers.signal)
      : undefined;

    await waitForShutdown();
    watchers.abort();
    await deposits?.loop;
  } finally {
    await state.close();
  }
}

/**
 * Build the deposit-mode clients and start the watcher poll loop. Returns the loop promise (still
 * running) so the caller can await a clean stop after aborting. Discovery is read-only.
 */
async function startDepositWatchers(
  config: RunConfig,
  publicConfig: EnvRegistryPublicConfig,
  state: StateStore,
  signal: AbortSignal,
): Promise<{ loop: Promise<void> }> {
  // The env registry validation guarantees these for the deposits mode.
  const registry = publicConfig.registry!;
  const l2Publisher = publicConfig.l2Publisher!;
  const node = createAztecNodeClient(config.aztecNodeUrl);
  const { publicClient, chainId } = await buildDepositL1(config.l1RpcUrl, node);

  const loop = runDepositWatchers({
    node,
    publicClient,
    store: state,
    registry,
    l2Publisher,
    portal: publicConfig.portal,
    rollupVersion: publicConfig.rollupVersion,
    chainId,
    resolverScope: config.resolverScope,
    resolverAllowlist: config.resolverAllowlist.map(addr => EthAddress.fromString(addr)),
    signal,
    logger: message => console.warn(message),
  });
  return { loop };
}

function waitForShutdown(): Promise<void> {
  return new Promise(resolve => {
    const shutdown = (): void => {
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      resolve();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });
}
