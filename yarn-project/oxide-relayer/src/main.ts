import { type AztecNode, createAztecNodeClient } from '@aztec/aztec.js/node';
import type { ViemPublicClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import type { RelayerMode, RunConfig } from './cli/config.js';
import { type EnvRegistryPublicConfig, resolveEnvRegistry } from './config/env_registry.js';
import { getL1PublicClient } from './deposits/clients.js';
import { DepositRelayer } from './deposits/deposit_relayer.js';
import { loadSigner } from './signers/index.js';
import { openSqliteStateStore } from './state/sqlite_store.js';
import type { RelayerDeployment, StateStore } from './state/types.js';

/**
 * Bootstrap the long-running relayer process.
 */
export async function runRelayer(config: RunConfig): Promise<void> {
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
      ? await startDepositRelayer(config, registry.publicConfig, state, node, publicClient, chainId)
      : undefined;

    await waitForShutdown();
    await deposits?.stop();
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
    deployment.l2Publisher = publicConfig.l2Publisher!.toString();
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
): Promise<DepositRelayer> {
  const registry = publicConfig.registry!;
  const l2Publisher = publicConfig.l2Publisher!;
  const depositRelayer = await DepositRelayer.create({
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
  });
  depositRelayer.start();
  return depositRelayer;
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
