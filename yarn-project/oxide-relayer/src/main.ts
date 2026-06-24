import type { RunConfig } from './cli/config.js';
import { resolveEnvRegistry } from './config/env_registry.js';
import { loadSigner } from './signers/index.js';
import { openSqliteStateStore } from './state/sqlite_store.js';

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

    await waitForShutdown();
  } finally {
    await state.close();
  }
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
