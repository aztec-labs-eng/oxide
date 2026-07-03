import {
  type RunConfig,
  type RunRelayerOptions,
  type StateStore,
  openSqliteStateStore,
  runRelayer,
} from '@oxide/oxide-relayer';

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Hex } from 'viem';

import {
  type AztecNodeRpcServer,
  startAztecNodeRpcServer,
  stopAztecNodeRpcServer,
} from './aztec_node_rpc.js';
import type { RollupSetup } from './rollup_setup.js';

export interface RelayerHarnessDeployment {
  chainId: bigint;
  portal: string;
  l2Token: string;
  rollupVersion: bigint;
  registry: string;
  sipaBroadcaster: string;
  enclaveUrl?: string;
}

export interface RelayerHarnessStartArgs {
  rollupSetup: RollupSetup;
  tempDirPrefix: string;
  relayerPrivateKey: Hex;
  deployment: RelayerHarnessDeployment;
  config: Omit<RunConfig, 'envRegistryUrl' | 'aztecNodeUrl' | 'state'>;
  runOptions?: Omit<RunRelayerOptions, 'shutdownSignal'>;
}

export class RelayerHarness {
  private stopped = false;

  private constructor(
    readonly store: StateStore,
    private readonly errorState: { error: unknown },
    private readonly dir: string,
    private readonly envVar: string,
    private readonly previousPrivateKey: string | undefined,
    private readonly nodeHttpServer: AztecNodeRpcServer,
    private readonly shutdownRelayer: AbortController,
    private readonly relayerPromise: Promise<void>,
  ) {}

  static async start(args: RelayerHarnessStartArgs): Promise<RelayerHarness> {
    const dir = await mkdtemp(path.join(os.tmpdir(), args.tempDirPrefix));
    const statePath = path.join(dir, 'state.sqlite');
    const envRegistryPath = path.join(dir, 'env-registry.json');
    let store: StateStore | undefined;
    let nodeHttpServer: AztecNodeRpcServer | undefined;
    const envVar = args.config.signer.privateKeyEnvVar;
    const previousPrivateKey = process.env[envVar];

    try {
      store = await openSqliteStateStore(statePath, args.deployment);
      await writeRelayerEnvRegistry(envRegistryPath, args.config.version, args.deployment);
      nodeHttpServer = await startAztecNodeRpcServer(args.rollupSetup);
      process.env[envVar] = args.relayerPrivateKey;

      const shutdownRelayer = new AbortController();
      const errorState = { error: undefined as unknown };
      const relayerConfig: RunConfig = {
        ...args.config,
        envRegistryUrl: envRegistryPath,
        aztecNodeUrl: nodeHttpServer.url,
        state: { backend: 'sqlite', sqlitePath: statePath },
      };
      const relayerPromise = runRelayer(relayerConfig, {
        shutdownSignal: shutdownRelayer.signal,
        ...args.runOptions,
      }).catch((err: unknown) => {
        errorState.error = err;
      });

      const harness = new RelayerHarness(
        store,
        errorState,
        dir,
        envVar,
        previousPrivateKey,
        nodeHttpServer,
        shutdownRelayer,
        relayerPromise,
      );
      return harness;
    } catch (err) {
      await cleanupRelayerHarness({
        store,
        dir,
        envVar,
        previousPrivateKey,
        nodeHttpServer,
      });
      throw err;
    }
  }

  assertHealthy(): void {
    if (this.errorState.error instanceof Error) {
      throw this.errorState.error;
    }
    if (this.errorState.error) {
      throw new Error('Relayer failed with a non-Error rejection');
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.shutdownRelayer.abort();
    await this.relayerPromise;
    await cleanupRelayerHarness({
      store: this.store,
      dir: this.dir,
      envVar: this.envVar,
      previousPrivateKey: this.previousPrivateKey,
      nodeHttpServer: this.nodeHttpServer,
    });
  }
}

async function writeRelayerEnvRegistry(
  envRegistryPath: string,
  version: string,
  deployment: RelayerHarnessDeployment,
): Promise<void> {
  await writeFile(
    envRegistryPath,
    JSON.stringify(
      {
        schemaVersion: '2',
        shared: {
          registry: deployment.registry,
        },
        versions: {
          [version]: {
            current: {
              version,
              portal: deployment.portal,
              l2Token: deployment.l2Token,
              rollupVersion: String(deployment.rollupVersion),
              enclaveUrl: deployment.enclaveUrl ?? '',
              l2SipaBroadcaster: deployment.sipaBroadcaster,
            },
            history: [],
          },
        },
      },
      null,
      2,
    ),
  );
}

async function cleanupRelayerHarness(args: {
  store: StateStore | undefined;
  dir: string;
  envVar: string;
  previousPrivateKey: string | undefined;
  nodeHttpServer: AztecNodeRpcServer | undefined;
}): Promise<void> {
  if (args.previousPrivateKey === undefined) {
    delete process.env[args.envVar];
  } else {
    process.env[args.envVar] = args.previousPrivateKey;
  }
  if (args.nodeHttpServer) {
    await stopAztecNodeRpcServer(args.nodeHttpServer);
  }
  await args.store?.close();
  await rm(args.dir, { recursive: true, force: true });
}
