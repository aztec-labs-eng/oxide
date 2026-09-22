import { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/foundation/eth-address';

import type { TeeSigner } from '@oxide/oxide-lib/types.js';
import { type RunConfig, type SqliteStateStore, openSqliteStateStore, runRelayer } from '@oxide/oxide-relayer';

import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { type Server, createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Hex } from 'viem';

import { type AztecNodeRpcServer, startAztecNodeRpcServer, stopAztecNodeRpcServer } from './aztec_node_rpc.js';
import type { Portal } from './portal.js';
import type { RollupSetup } from './rollup_setup.js';

export interface RelayerHarnessDeployment {
  chainId: bigint;
  label: string;
  /** The Portal the deployment settles into; the key its SIPA implementations are blessed under. */
  portal: string;
  l2Token: string;
  rollupVersion: bigint;
  nameRegistry: string;
  accountMetadataRegistry: string;
  sipaFactory: string;
  broadcaster: string;
  enclaveUrl: string;
  depositSubsidy: string;
  withdrawalSubsidy: string;
  proverSubsidy: string;
  plainWithdrawalExecutor: string;
  operationExecutor: string;
  fpcFunder: string;
}

export interface RelayerHarnessStartArgs {
  rollupSetup: RollupSetup;
  tempDirPrefix: string;
  relayerPrivateKey: Hex;
  deployment: RelayerHarnessDeployment;
  config: Omit<RunConfig, 'deploymentEnvManifestUrl' | 'portal' | 'aztecNodeUrl' | 'state' | 'sdnUrl'>;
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
        broadcaster: args.deployment.broadcaster,
      });
      await writeRelayerDeploymentEnvManifest(deploymentEnvManifestPath, args.deployment);
      nodeHttpServer = await startAztecNodeRpcServer(args.rollupSetup);
      sdnServer = await startSdnFixtureServer();
      process.env[envVar] = args.relayerPrivateKey;

      const shutdownRelayer = new AbortController();
      const errorState = { error: undefined as unknown };
      const relayerConfig: RunConfig = {
        ...args.config,
        deploymentEnvManifestUrl: deploymentEnvManifestPath,
        portal: EthAddress.fromString(args.deployment.portal),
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

type RelayerManifestEntry = Omit<RelayerHarnessDeployment, 'chainId'>;

/** Filler for the fields a test does not exercise: label `local`, zero addresses, no enclave. */
const RELAYER_MANIFEST_FILLER: Omit<RelayerManifestEntry, 'portal' | 'rollupVersion'> = {
  label: 'local',
  l2Token: AztecAddress.ZERO.toString(),
  nameRegistry: EthAddress.ZERO.toString(),
  accountMetadataRegistry: EthAddress.ZERO.toString(),
  sipaFactory: EthAddress.ZERO.toString(),
  broadcaster: AztecAddress.ZERO.toString(),
  enclaveUrl: '',
  depositSubsidy: EthAddress.ZERO.toString(),
  withdrawalSubsidy: EthAddress.ZERO.toString(),
  proverSubsidy: EthAddress.ZERO.toString(),
  plainWithdrawalExecutor: EthAddress.ZERO.toString(),
  operationExecutor: EthAddress.ZERO.toString(),
  fpcFunder: EthAddress.ZERO.toString(),
};

/**
 * Build the deployment entry for a portal under test. The portal and the rollup setup give every address that
 * the suite does not deploy itself, so a caller names only its own contracts, such as the broadcaster or the
 * operation executor. An address that stays unnamed keeps the zero-address filler, which stops the relayer from
 * reaching a component that the suite does not exercise.
 */
export function relayerDeploymentFor(
  portal: Portal,
  rollupSetup: RollupSetup,
  overrides: Partial<RelayerHarnessDeployment> = {},
): RelayerHarnessDeployment {
  const { l1Client, rollupVersion } = rollupSetup.context.deployL1ContractsValues;
  return {
    ...RELAYER_MANIFEST_FILLER,
    chainId: BigInt(l1Client.chain.id),
    portal: portal.portal.address.toString(),
    l2Token: portal.contract.address.toString(),
    rollupVersion: BigInt(rollupVersion),
    nameRegistry: rollupSetup.nameRegistry.toString(),
    sipaFactory: rollupSetup.sipaFactory.toString(),
    withdrawalSubsidy: portal.withdrawalSubsidyAddress.toString(),
    proverSubsidy: portal.proverSubsidyAddress.toString(),
    plainWithdrawalExecutor: portal.plainWithdrawalExecutorAddress.toString(),
    fpcFunder: portal.fpcFunderAddress.toString(),
    ...overrides,
  };
}

/** Write a one-entry v4 manifest for a local relayer run. Unset fields take the filler values. */
export async function writeRelayerDeploymentEnvManifest(
  deploymentEnvManifestPath: string,
  entry: Partial<RelayerManifestEntry> & Pick<RelayerManifestEntry, 'portal' | 'rollupVersion'>,
): Promise<void> {
  const deployment: RelayerManifestEntry = { ...RELAYER_MANIFEST_FILLER, ...entry };
  await writeFile(
    deploymentEnvManifestPath,
    JSON.stringify(
      {
        schemaVersion: '4',
        deployments: [
          {
            label: deployment.label,
            portal: deployment.portal,
            l2Token: deployment.l2Token,
            rollupVersion: String(deployment.rollupVersion),
            enclaveUrl: deployment.enclaveUrl,
            nameRegistry: deployment.nameRegistry,
            accountMetadataRegistry: deployment.accountMetadataRegistry,
            sipaFactory: deployment.sipaFactory,
            l2Broadcaster: deployment.broadcaster,
            depositSubsidy: deployment.depositSubsidy,
            withdrawalSubsidy: deployment.withdrawalSubsidy,
            proverSubsidy: deployment.proverSubsidy,
            plainWithdrawalExecutor: deployment.plainWithdrawalExecutor,
            operationExecutor: deployment.operationExecutor,
            fpcFunder: deployment.fpcFunder,
          },
        ],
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

export async function startSdnFixtureServer(): Promise<Server> {
  const server = createServer((_, res) => res.end(SDN_FIXTURE));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return server;
}

export function sdnFixtureUrl(server: Server): string {
  const { port } = server.address() as { port: number };
  return `http://127.0.0.1:${port}/SDN.XML`;
}
