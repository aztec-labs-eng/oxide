import { AztecAddress } from '@aztec/aztec.js/addresses';
import { TimeoutError } from '@aztec/foundation/error';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';

import type { TeeSigner } from '@oxide/oxide-lib/types.js';
import {
  type PendingL1Operation,
  type RunConfig,
  type SqliteStateStore,
  openSqliteStateStore,
  runRelayer,
} from '@oxide/oxide-relayer';

import { expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { type Server, createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Hex } from 'viem';

import {
  type AztecNodeRpcServer,
  startAztecNodeRpcServer,
  startProverNodeAdminRpcServer,
  stopAztecNodeRpcServer,
} from './aztec_node_rpc.js';
import type { Portal } from './portal/portal.js';
import type { RollupSetup } from './rollup/rollup_setup.js';

/** What the relayer decided about an operation it evaluated: settled it, or deferred it below its profit floor. */
export type RelayerDecision = 'executed' | 'unprofitable';

export interface RelayerHarnessDeployment {
  chainId: bigint;
  label: string;
  /** The Portal the deployment settles into; the key its SIPA implementations are blessed under. */
  portal: string;
  l2Token: string;
  token: string;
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
  /** The deployment that the relayer is pinned to. `store` reads its state. */
  deployment: RelayerHarnessDeployment;
  /** Earlier deployments on the same rollup. The relayer runs a worker for each and settles their withdrawals. */
  historical?: RelayerHarnessDeployment[];
  config: Omit<RunConfig, 'deploymentEnvManifestUrl' | 'receipts' | 'disableExecution' | 'aztecNodeUrl' | 'state' | 'sdnUrl'>;
  teeSigner?: TeeSigner;
  /**
   * Serve the suite's prover node on an admin server that requires an API key, and point the relayer's
   * `proverNodeUrl` and `proverNodeApiKey` at it.
   */
  serveProverNode?: boolean;
}

const SDN_FIXTURE = readFileSync(new URL('../../../watcher-lib/src/sanctions/fixtures/sdn.xml', import.meta.url));

/** The relayer keeps one SQLite file per deployment and puts the portal address in its name. */
const STATE_PATH_TEMPLATE = 'state-{portal}.sqlite';

const PROVER_NODE_API_KEY = 'e2e-prover-node-api-key';

export class RelayerHarness {
  private stopped = false;

  private constructor(
    readonly store: SqliteStateStore,
    /** The state of each historical deployment, in the order of {@link RelayerHarnessStartArgs.historical}. */
    readonly historicalStores: SqliteStateStore[],
    private readonly errorState: { error: unknown },
    private readonly dir: string,
    private readonly envVar: string,
    private readonly previousPrivateKey: string | undefined,
    private readonly nodeHttpServer: AztecNodeRpcServer,
    private readonly proverNodeHttpServer: AztecNodeRpcServer | undefined,
    private readonly sdnServer: Server,
    private readonly shutdownRelayer: AbortController,
    private readonly relayerPromise: Promise<void>,
  ) {}

  static async start(args: RelayerHarnessStartArgs): Promise<RelayerHarness> {
    const dir = await mkdtemp(path.join(os.tmpdir(), args.tempDirPrefix));
    const stateTemplate = path.join(dir, STATE_PATH_TEMPLATE);
    const deploymentEnvManifestPath = path.join(dir, 'deployment-env-manifest.json');
    const receipts = {
      bridge: path.join(dir, 'bridge-receipt.json'),
      channel: path.join(dir, 'channel-receipt.json'),
      fleet: path.join(dir, 'fleet-receipt.json'),
    };
    const historical = args.historical ?? [];
    const stores: SqliteStateStore[] = [];
    let nodeHttpServer: AztecNodeRpcServer | undefined;
    let proverNodeHttpServer: AztecNodeRpcServer | undefined;
    let sdnServer: Server | undefined;
    const envVar = args.config.signer.privateKeyEnvVar;
    const previousPrivateKey = process.env[envVar];

    try {
      for (const deployment of [args.deployment, ...historical]) {
        stores.push(
          await openSqliteStateStore(stateTemplate.replace('{portal}', deployment.portal.toLowerCase()), {
            chainId: deployment.chainId,
            portal: deployment.portal,
            l2Token: deployment.l2Token,
            rollupVersion: deployment.rollupVersion,
            broadcaster: deployment.broadcaster,
          }),
        );
      }
      await writeRelayerDeploymentEnvManifest(deploymentEnvManifestPath, args.deployment, historical);
      await writeRelayerReceipts(receipts, args.deployment);
      nodeHttpServer = await startAztecNodeRpcServer(args.rollupSetup);
      if (args.serveProverNode) {
        proverNodeHttpServer = await startProverNodeAdminRpcServer(args.rollupSetup, PROVER_NODE_API_KEY);
      }
      sdnServer = await startSdnFixtureServer();
      process.env[envVar] = args.relayerPrivateKey;

      const shutdownRelayer = new AbortController();
      const errorState = { error: undefined as unknown };
      const relayerConfig: RunConfig = {
        ...args.config,
        receipts,
        disableExecution: false,
        deploymentEnvManifestUrl: deploymentEnvManifestPath,
        aztecNodeUrl: nodeHttpServer.url,
        ...(proverNodeHttpServer
          ? { proverNodeUrl: proverNodeHttpServer.url, proverNodeApiKey: PROVER_NODE_API_KEY }
          : {}),
        state: { backend: 'sqlite', sqlitePath: stateTemplate },
        sdnUrl: sdnFixtureUrl(sdnServer),
      };
      const relayerPromise = runRelayer(relayerConfig, {
        shutdownSignal: shutdownRelayer.signal,
        teeSigner: args.teeSigner,
      }).catch((err: unknown) => {
        errorState.error = err;
      });

      const [store, ...historicalStores] = stores;
      return new RelayerHarness(
        store,
        historicalStores,
        errorState,
        dir,
        envVar,
        previousPrivateKey,
        nodeHttpServer,
        proverNodeHttpServer,
        sdnServer,
        shutdownRelayer,
        relayerPromise,
      );
    } catch (err) {
      await cleanupRelayerHarness({
        stores,
        dir,
        envVar,
        previousPrivateKey,
        nodeHttpServer,
        proverNodeHttpServer,
        sdnServer,
      });
      throw err;
    }
  }

  /** The admin server of the prover node, if {@link RelayerHarnessStartArgs.serveProverNode} started one. */
  get proverNodeUrl(): string | undefined {
    return this.proverNodeHttpServer?.url;
  }

  assertHealthy(): void {
    if (this.errorState.error instanceof Error) {
      throw this.errorState.error;
    }
    if (this.errorState.error) {
      throw new Error('Relayer failed with a non-Error rejection');
    }
  }

  /**
   * Waits for the relayer to store the operation in a state that `predicate` accepts, and returns that row. The
   * relayer can discover, quote and execute an operation before the sender's receipt poll resolves, so the row can
   * be past `pending` at the first check. `store` is the pinned deployment's state unless the caller gives a
   * historical one.
   */
  async waitForOperation(
    operationId: Hex,
    predicate: (row: PendingL1Operation) => boolean = () => true,
    store: SqliteStateStore = this.store,
  ): Promise<PendingL1Operation> {
    return await retryUntil(
      async () => {
        this.assertHealthy();
        const row = await store.getPendingL1Operation(operationId);
        return row && predicate(row) ? row : undefined;
      },
      `L1 operation ${operationId}`,
      180,
      1,
    );
  }

  /**
   * Waits for what the relayer decides about `operationId` in evaluations it writes after `after` (epoch ms):
   * `executed`, or `unprofitable` once two consecutive evaluations defer the operation. The second evaluation starts
   * after the first one is written, so it reads only inputs from after `after`, even when the first one was already
   * running. An evaluation that fails, for example because an input changed while it ran, only makes this wait. So
   * does a charged attempt: the relayer can quote an operation again after its settlement lands and before it records
   * the operation as executed, and that quote reverts. A dropped or blocked operation throws.
   */
  async waitForDecision(
    operationId: Hex,
    { after = Date.now(), store = this.store }: { after?: number; store?: SqliteStateStore } = {},
  ): Promise<RelayerDecision> {
    let deferredAt: number | undefined;
    let last: PendingL1Operation | undefined;
    const describeRow = (row: PendingL1Operation | undefined) =>
      row
        ? `status ${row.status}, reason ${row.lastReason}, attempts ${row.attempts}, ` +
          `checked at ${row.lastCheckedAt?.toISOString()}`
        : 'not stored';
    try {
      return await retryUntil(
        async (): Promise<RelayerDecision | undefined> => {
          this.assertHealthy();
          const row = (last = await store.getPendingL1Operation(operationId));
          if (row?.status === 'executed') {
            return 'executed';
          }
          if (row?.status === 'dropped' || row?.status === 'blocked') {
            throw new Error(`L1 operation ${operationId} left the relayer's decision: ${describeRow(row)}`);
          }
          const checkedAt = row?.lastCheckedAt?.getTime();
          if (row?.status !== 'pending' || checkedAt === undefined || checkedAt <= after) {
            return undefined;
          }
          if (row.lastReason !== 'unprofitable') {
            deferredAt = undefined;
            return undefined;
          }
          if (deferredAt !== undefined && checkedAt > deferredAt) {
            return 'unprofitable';
          }
          deferredAt ??= checkedAt;
          return undefined;
        },
        `the relayer's decision on L1 operation ${operationId}`,
        180,
        1,
      );
    } catch (err) {
      if (err instanceof TimeoutError) {
        throw new Error(`No decision on L1 operation ${operationId}; last seen: ${describeRow(last)}`);
      }
      throw err;
    }
  }

  /**
   * Expects that the relayer never stores `operationId`. The sentinel is an operation from a later L2 block that the
   * relayer executes. The relayer reads L2 blocks in order, so after it executes the sentinel, the absent row is a
   * decision and not a race with discovery.
   */
  async expectNeverStored(operationId: Hex, sentinelId: Hex, store: SqliteStateStore = this.store): Promise<void> {
    await this.waitForOperation(sentinelId, row => row.status === 'executed', store);
    expect(await store.getPendingL1Operation(operationId)).toBeUndefined();
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.shutdownRelayer.abort();
    await this.relayerPromise;
    await cleanupRelayerHarness({
      stores: [this.store, ...this.historicalStores],
      dir: this.dir,
      envVar: this.envVar,
      previousPrivateKey: this.previousPrivateKey,
      nodeHttpServer: this.nodeHttpServer,
      proverNodeHttpServer: this.proverNodeHttpServer,
      sdnServer: this.sdnServer,
    });
  }
}

type RelayerManifestEntry = Omit<RelayerHarnessDeployment, 'chainId'>;

/** Feed the receipt-based relayer the contracts that this suite deployed on its local chain. */
async function writeRelayerReceipts(
  paths: RunConfig['receipts'],
  deployment: RelayerHarnessDeployment,
): Promise<void> {
  const anchorSha256 = 'e'.repeat(64);
  const chain = {
    l1ChainId: Number(deployment.chainId),
    l1GenesisHash: `0x${'0'.repeat(64)}`,
    rollupVersion: deployment.rollupVersion.toString(),
    rollup: deployment.portal,
  };
  await Promise.all([
    writeFile(paths.bridge, JSON.stringify({
      kind: 'bridge',
      id: deployment.label,
      environment: 'e2e',
      stage: 'verified',
      anchorSha256,
      ...chain,
      portal: deployment.portal,
      token: deployment.l2Token,
      withdrawalSubsidy: deployment.withdrawalSubsidy,
      proverSubsidy: deployment.proverSubsidy,
      plainWithdrawalExecutor: deployment.plainWithdrawalExecutor,
      fpcFunder: deployment.fpcFunder,
    })),
    writeFile(paths.channel, JSON.stringify({
      kind: 'channel',
      environment: 'e2e',
      stage: 'verified',
      ...chain,
      executor: { address: deployment.operationExecutor },
      broadcaster: { address: deployment.broadcaster },
    })),
    writeFile(paths.fleet, JSON.stringify({
      kind: 'fleet',
      readiness: { ready: true },
      requires: { bridge: { kind: 'bridge', id: deployment.label, anchorSha256 } },
      // eslint-disable-next-line camelcase
      outputs: { services: { router_url: deployment.enclaveUrl || 'https://enclave.example' } },
    })),
  ]);
}

/** A manifest entry with the fields a test names. The other fields take the filler values. */
type RelayerManifestInput = Partial<RelayerManifestEntry> &
  Pick<RelayerManifestEntry, 'portal' | 'rollupVersion' | 'token'>;

/** Filler for the fields a test does not exercise: label `local`, zero addresses, no enclave. */
const RELAYER_MANIFEST_FILLER: Omit<RelayerManifestEntry, 'portal' | 'rollupVersion' | 'token'> = {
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
 * Build the deployment entry for a portal that the suite deploys without `PortalFactory`. The caller names the
 * environment token and the addresses that the suite exercises. An address that stays unnamed keeps the
 * zero-address filler.
 */
export function relayerDeploymentAt(
  portal: string,
  rollupSetup: RollupSetup,
  overrides: Partial<RelayerHarnessDeployment> & Pick<RelayerHarnessDeployment, 'token'>,
): RelayerHarnessDeployment {
  const { l1Client, rollupVersion } = rollupSetup.context.deployL1ContractsValues;
  return {
    ...RELAYER_MANIFEST_FILLER,
    chainId: BigInt(l1Client.chain.id),
    portal,
    rollupVersion: BigInt(rollupVersion),
    ...overrides,
  };
}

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
  return relayerDeploymentAt(portal.portal.address.toString(), rollupSetup, {
    l2Token: portal.contract.address.toString(),
    token: portal.token.address,
    nameRegistry: rollupSetup.nameRegistry.toString(),
    sipaFactory: rollupSetup.sipaFactory.toString(),
    withdrawalSubsidy: portal.withdrawalSubsidyAddress.toString(),
    proverSubsidy: portal.proverSubsidyAddress.toString(),
    plainWithdrawalExecutor: portal.plainWithdrawalExecutorAddress.toString(),
    fpcFunder: portal.fpcFunderAddress.toString(),
    ...overrides,
  });
}

/** Write a v4 manifest for a local relayer run: the pinned entry, then one entry for each historical deployment. */
async function writeRelayerDeploymentEnvManifest(
  deploymentEnvManifestPath: string,
  entry: RelayerManifestInput,
  historical: RelayerManifestInput[] = [],
): Promise<void> {
  await writeFile(
    deploymentEnvManifestPath,
    JSON.stringify(
      {
        schemaVersion: '4',
        deployments: [
          manifestDeployment(entry),
          // The relayer runs a worker only for a historical deployment that settles withdrawals as L1 operations.
          ...historical.map(deployment => ({ ...manifestDeployment(deployment), withdrawalProtocol: 'l1-operation' })),
        ],
      },
      null,
      2,
    ),
  );
}

function manifestDeployment(entry: RelayerManifestInput) {
  const deployment: RelayerManifestEntry = { ...RELAYER_MANIFEST_FILLER, ...entry };
  return {
    label: deployment.label,
    portal: deployment.portal,
    l2Token: deployment.l2Token,
    token: deployment.token,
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
  };
}

async function cleanupRelayerHarness(args: {
  stores: SqliteStateStore[];
  dir: string;
  envVar: string;
  previousPrivateKey: string | undefined;
  nodeHttpServer: AztecNodeRpcServer | undefined;
  proverNodeHttpServer: AztecNodeRpcServer | undefined;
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
  if (args.proverNodeHttpServer) {
    await stopAztecNodeRpcServer(args.proverNodeHttpServer);
  }
  args.sdnServer?.close();
  for (const store of args.stores) {
    await store.close();
  }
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
