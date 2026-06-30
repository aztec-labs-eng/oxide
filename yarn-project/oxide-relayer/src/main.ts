import { type AztecNode, createAztecNodeClient } from '@aztec/aztec.js/node';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import type { ExtendedViemWalletClient, ViemPublicClient } from '@aztec/ethereum/types';

import type { RelayerMode, RunConfig } from './cli/config.js';
import { type EnvRegistryPublicConfig, resolveEnvRegistry } from './config/env_registry.js';
import { DepositRelayer } from './deposits/deposit_relayer.js';
import { getL1PublicClient } from './deposits/l1_utils.js';
import { type LoadedSigner, loadSigner } from './signers/index.js';
import { openSqliteStateStore } from './state/sqlite_store.js';
import type { RelayerDeployment, StateStore } from './state/types.js';
import { startWithdrawals } from './withdrawals/index.js';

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

  const node = createAztecNodeClient(config.aztecNodeUrl);
  const { publicClient, chainId } = await getL1PublicClient(config.l1RpcUrl, node);
  const deployment = relayerDeploymentFromConfig(registry.publicConfig, chainId, config.modes);
  const state = await openSqliteStateStore(config.state.sqlitePath, deployment);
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
      ? await startDepositRelayer(config, registry.publicConfig, state, node, publicClient, chainId, signer)
      : undefined;

    // TODO: run discovery/simulation without submission when disableSubmission is set (relayer.md).
    const withdrawals =
      config.modes.includes('withdrawals') && !config.disableSubmission && signer
        ? await startWithdrawals(config, registry.publicConfig, state, signer, node)
        : undefined;
    if (config.modes.includes('withdrawals') && config.disableSubmission) {
      console.log('withdrawals mode is enabled but submission is disabled; withdrawal processor will not start.');
    }

    await waitForShutdown(opts.shutdownSignal);
    await Promise.all([deposits?.stop(), withdrawals?.stop()]);
  } finally {
    await state.close();
  }
}

function relayerDeploymentFromConfig(
  publicConfig: EnvRegistryPublicConfig,
  chainId: bigint,
  modes: RelayerMode[],
): RelayerDeployment {
  const deployment: RelayerDeployment = {
    chainId,
    portal: publicConfig.portal.toString(),
    l2Token: publicConfig.l2Token.toString(),
    rollupVersion: publicConfig.rollupVersion,
  };
  if (modes.includes('deposits')) {
    deployment.registry = publicConfig.registry!.toString();
    deployment.sipaBroadcaster = publicConfig.sipaBroadcaster!.toString();
  }
  return deployment;
}

/** Build deposit-mode clients, start the deposit poll loop, and return the relayer handle. */
async function startDepositRelayer(
  config: RunConfig,
  publicConfig: EnvRegistryPublicConfig,
  state: StateStore,
  node: AztecNode,
  publicClient: ViemPublicClient,
  chainId: bigint,
  signer: LoadedSigner | undefined,
): Promise<DepositRelayer> {
  const registry = publicConfig.registry!;
  const sipaBroadcaster = publicConfig.sipaBroadcaster!;
  const walletClient: ExtendedViemWalletClient | undefined = signer
    ? createExtendedL1Client([config.l1RpcUrl], signer.account, publicClient.chain)
    : undefined;

  const depositRelayer = await DepositRelayer.create({
    node,
    publicClient,
    walletClient,
    store: state,
    registry,
    sipaBroadcaster,
    portal: publicConfig.portal,
    rollupVersion: publicConfig.rollupVersion,
    chainId,
    resolverScope: config.resolverScope,
    resolverAllowlist: config.resolverAllowlist,
    depositSubmission: config.depositSubmission,
  });
  depositRelayer.start();
  return depositRelayer;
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
