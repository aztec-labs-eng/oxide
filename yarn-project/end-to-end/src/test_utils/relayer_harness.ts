import type { TeeSigner } from '@oxide/oxide-lib/types.js';
import { type RunConfig, type SqliteStateStore, openSqliteStateStore, runRelayer } from '@oxide/oxide-relayer';

import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { type Server, createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Hex } from 'viem';

import { type AztecNodeRpcServer, startAztecNodeRpcServer, stopAztecNodeRpcServer } from './aztec_node_rpc.js';
import type { RollupSetup } from './rollup_setup.js';

export interface RelayerHarnessDeployment {
  chainId: bigint;
  portal: string;
  l2Token: string;
  rollupVersion: bigint;
  accountRegistry: string;
  sipaFactory: string;
  sipaBroadcaster: string;
  enclaveUrl: string;
  depositSubsidyManager: string;
  withdrawalSubsidyManager: string;
  plainWithdrawalExecutor: string;
  operationExecutor: string;
  fpcFunder: string;
}

export interface RelayerHarnessStartArgs {
  rollupSetup: RollupSetup;
  tempDirPrefix: string;
  relayerPrivateKey: Hex;
  deployment: RelayerHarnessDeployment;
  config: Omit<RunConfig, 'deploymentEnvManifestUrl' | 'aztecNodeUrl' | 'state' | 'sdnUrl'>;
  teeSigner?: TeeSigner;
}

const SDN_FIXTURE = readFileSync(new URL('../../../watcher-lib/src/sanctions/fixtures/sdn.xml', import.meta.url));

export class RelayerHarness {
  private stopped = false;

  private constructor(
    readonly store: SqliteStateStore,
    private readonly errorState: { error: unknown },
    private readonly dir: string,
    private readonly envVar: string,
    private readonly previousPrivateKey: string | undefined,
    private readonly nodeHttpServer: AztecNodeRpcServer,
    private readonly sdnServer: Server,
    private readonly shutdownRelayer: AbortController,
    private readonly relayerPromise: Promise<void>,
  ) {}

  static async start(args: RelayerHarnessStartArgs): Promise<RelayerHarness> {
    const dir = await mkdtemp(path.join(os.tmpdir(), args.tempDirPrefix));
    const statePath = path.join(dir, 'state.sqlite');
    const deploymentEnvManifestPath = path.join(dir, 'deployment-env-manifest.json');
    let store: SqliteStateStore | undefined;
    let nodeHttpServer: AztecNodeRpcServer | undefined;
    let sdnServer: Server | undefined;
    const envVar = args.config.signer.privateKeyEnvVar;
    const previousPrivateKey = process.env[envVar];

    try {
      store = await openSqliteStateStore(statePath, {
        chainId: args.deployment.chainId,
        portal: args.deployment.portal,
        l2Token: args.deployment.l2Token,
        rollupVersion: args.deployment.rollupVersion,
        registry: args.deployment.accountRegistry,
        sipaBroadcaster: args.deployment.sipaBroadcaster,
      });
      await writeRelayerDeploymentEnvManifest(deploymentEnvManifestPath, args.config.version, args.deployment);
      nodeHttpServer = await startAztecNodeRpcServer(args.rollupSetup);
      sdnServer = await startSdnFixtureServer();
      process.env[envVar] = args.relayerPrivateKey;

      const shutdownRelayer = new AbortController();
      const errorState = { error: undefined as unknown };
      const relayerConfig: RunConfig = {
        ...args.config,
        deploymentEnvManifestUrl: deploymentEnvManifestPath,
        aztecNodeUrl: nodeHttpServer.url,
        state: { backend: 'sqlite', sqlitePath: statePath },
        sdnUrl: sdnFixtureUrl(sdnServer),
      };
      const relayerPromise = runRelayer(relayerConfig, {
        shutdownSignal: shutdownRelayer.signal,
        teeSigner: args.teeSigner,
      }).catch((err: unknown) => {
        errorState.error = err;
      });

      return new RelayerHarness(
        store,
        errorState,
        dir,
        envVar,
        previousPrivateKey,
        nodeHttpServer,
        sdnServer,
        shutdownRelayer,
        relayerPromise,
      );
    } catch (err) {
      await cleanupRelayerHarness({
        store,
        dir,
        envVar,
        previousPrivateKey,
        nodeHttpServer,
        sdnServer,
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
      sdnServer: this.sdnServer,
    });
  }
}

async function writeRelayerDeploymentEnvManifest(
  deploymentEnvManifestPath: string,
  version: string,
  deployment: RelayerHarnessDeployment,
): Promise<void> {
  await writeFile(
    deploymentEnvManifestPath,
    JSON.stringify(
      {
        schemaVersion: '3',
        shared: {
          accountRegistry: deployment.accountRegistry,
          sipaFactory: deployment.sipaFactory,
        },
        versions: {
          [version]: {
            current: {
              version,
              portal: deployment.portal,
              l2Token: deployment.l2Token,
              rollupVersion: String(deployment.rollupVersion),
              enclaveUrl: deployment.enclaveUrl,
              l2SipaBroadcaster: deployment.sipaBroadcaster,
              depositSubsidyManager: deployment.depositSubsidyManager,
              withdrawalSubsidyManager: deployment.withdrawalSubsidyManager,
              plainWithdrawalExecutor: deployment.plainWithdrawalExecutor,
              operationExecutor: deployment.operationExecutor,
              fpcFunder: deployment.fpcFunder,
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
  store: SqliteStateStore | undefined;
  dir: string;
  envVar: string;
  previousPrivateKey: string | undefined;
  nodeHttpServer: AztecNodeRpcServer | undefined;
  sdnServer: Server | undefined;
}): Promise<void> {
  if (args.previousPrivateKey === undefined) {
    delete process.env[args.envVar];
  } else {
    process.env[args.envVar] = args.previousPrivateKey;
  }
  if (args.nodeHttpServer) {
    await stopAztecNodeRpcServer(args.nodeHttpServer);
  }
  args.sdnServer?.close();
  await args.store?.close();
  await rm(args.dir, { recursive: true, force: true });
}

async function startSdnFixtureServer(): Promise<Server> {
  const server = createServer((_, res) => res.end(SDN_FIXTURE));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return server;
}

function sdnFixtureUrl(server: Server): string {
  const { port } = server.address() as { port: number };
  return `http://127.0.0.1:${port}/SDN.XML`;
}
