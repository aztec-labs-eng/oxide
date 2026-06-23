import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';

import type { RunConfig } from './cli/config.js';
import { type EnvRegistryPublicConfig, resolveEnvRegistry } from './config/env_registry.js';
import { getL1PublicClient } from './deposits/clients.js';
import { DepositWatchers } from './deposits/watcher.js';
import { type LoadedSigner, loadSigner } from './signers/index.js';
import { openSqliteStateStore } from './state/sqlite_store.js';
import type { StateStore } from './state/types.js';

/**
 * Bootstrap the long-running relayer process.
 */
export interface RunRelayerOptions {
  shutdownSignal?: AbortSignal;
}

export async function runRelayer(config: RunConfig, opts: RunRelayerOptions = {}): Promise<void> {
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

    const deposits = config.modes.includes('deposits')
      ? await startDepositWatchers(config, registry.publicConfig, state, signer)
      : undefined;

    await waitForShutdown(opts.shutdownSignal);
    await deposits?.stop();
  } finally {
    await state.close();
  }
}

/** Build deposit-mode clients, start the poll loop, and return the watcher handle. */
async function startDepositWatchers(
  config: RunConfig,
  publicConfig: EnvRegistryPublicConfig,
  state: StateStore,
  signer: LoadedSigner | undefined,
): Promise<DepositWatchers> {
  // The env registry validation guarantees these for the deposits mode.
  const registry = publicConfig.registry!;
  const l2Publisher = publicConfig.l2Publisher!;
  const node = createAztecNodeClient(config.aztecNodeUrl);
  const { publicClient, chainId } = await getL1PublicClient(config.l1RpcUrl, node);
  await state.ensureIdentity({
    chainId,
    portal: publicConfig.portal.toString(),
    l2Token: publicConfig.l2Token.toString(),
    rollupVersion: publicConfig.rollupVersion,
    registry: registry.toString(),
    l2Publisher: l2Publisher.toString(),
  });

  // Only build a write client when submission is enabled; the nonce manager rides on the signer account.
  const walletClient: ExtendedViemWalletClient | undefined = signer
    ? createExtendedL1Client([config.l1RpcUrl], signer.account, publicClient.chain)
    : undefined;

  const watchers = await DepositWatchers.create({
    node,
    publicClient,
    walletClient,
    store: state,
    registry,
    l2Publisher,
    portal: publicConfig.portal,
    rollupVersion: publicConfig.rollupVersion,
    chainId,
    resolverScope: config.resolverScope,
    resolverAllowlist: config.resolverAllowlist,
    depositSubmission: config.depositSubmission,
  });
  watchers.start();
  return watchers;
}

function waitForShutdown(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.resolve();
  }

  return new Promise(resolve => {
    const shutdown = (): void => {
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      signal?.removeEventListener('abort', shutdown);
      resolve();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    signal?.addEventListener('abort', shutdown, { once: true });
  });
}
