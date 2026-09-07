import { AztecAddress } from '@aztec/aztec.js/addresses';
import { RollupArtifact } from '@aztec/ethereum/l1-artifacts';
import { Buffer32 } from '@aztec/foundation/buffer';
import { EthAddress } from '@aztec/foundation/eth-address';

import {
  AccountMetadataRegistryAbi,
  DepositSubsidyManagerAbi,
  IFPCFunderAbi,
  MockV3AggregatorAbi,
  OperationExecutorAbi,
  OxidePortalAbi,
  PoolAbi,
  SIPAFactoryAbi,
  TestERC20Abi,
  WithdrawalSubsidyManagerAbi,
} from '@oxide/l1-contracts';
import { PermanentError } from '@oxide/oxide-client/errors.js';
import { P256PublicKey, type TeeSigner } from '@oxide/oxide-lib/types.js';

import { priceFeedForChainId } from '@atlatl/atlatl-js';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { type Server, createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import type { RelayerMode, RunConfig } from '../cli/config.js';
import { DEFAULT_DEPOSIT_POLL_INTERVAL_MS } from '../deposits/deposit_relayer.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '../l1_submission_rpc.js';
import { runRelayer } from '../main.js';
import { type FakeL1Contract, type FakeL1Rpc, REVERT, startFakeL1Rpc } from './fake_l1_rpc.js';

export interface RelayerBootOptions {
  modes: RelayerMode[];
  historicalCount: number;
  aztecNodeUrl: string;
  aztecNodeApiKey?: string;
  depositPollIntervalMs?: number;
  l1OperationsPollIntervalMs?: number;
  withdrawalPollIntervalMs?: number;
  fpcFundingPollIntervalMs?: number;
  rollupAnswers?: Record<string, unknown>;
}

export interface BootedRelayer {
  l1: FakeL1Rpc;
  portals: string[];
  failure(): unknown;
  stop(): Promise<void>;
}

const PRIVATE_KEY_ENV_VAR = 'OXIDE_DIAGNOSTICS_RELAYER_KEY';
const THROWAWAY_PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const SDN_FIXTURE = readFileSync(new URL('../../../watcher-lib/src/sanctions/fixtures/sdn.xml', import.meta.url));

const address = (index: number) => `0x${index.toString(16).padStart(40, '0')}`;
export const CURRENT_PORTAL = address(0x100);
const POOL = address(0x200);
const UNDERLYING = address(0x300);
const ROLLUP = address(0x400);
const OUTBOX = address(0x500);
const INBOX = address(0x600);
const REGISTRY = address(0x700);
const SIPA_FACTORY = address(0x800);
const SUBSIDY_MANAGER = address(0x900);
const OPERATION_EXECUTOR = address(0xa00);
const FPC_FUNDER = address(0xb00);
const SIPA_IMPLEMENTATION = address(0xc00);
export const L2_PORTAL = `0x${'11'.repeat(31)}00`;
export const PRICE_FEED = priceFeedForChainId(31337n).toString();

export function fakeTeeSigner(): TeeSigner {
  const refuse = () => Promise.reject(new PermanentError('simulated TEE signer refuses every request'));
  return {
    publicKey: { x: Buffer32.random(), y: Buffer32.random() },
    ethAddress: EthAddress.random(),
    encryptionPublicKey: new P256PublicKey(Buffer32.random(), Buffer32.random()),
    signTokenOperation: refuse,
    signWithdrawalFinalization: refuse,
    signFrozenNotesRefundFinalization: refuse,
    signFrozenDepositRefundFinalization: refuse,
    signUnprocessedDepositRefundFinalization: refuse,
  };
}

function manifestEntry(label: string, portal: string) {
  return {
    label,
    portal,
    pool: POOL,
    l2Token: AztecAddress.fromStringUnsafe(L2_PORTAL).toString(),
    rollupVersion: '1',
    enclaveUrl: 'http://127.0.0.1:1',
    nameRegistry: REGISTRY,
    accountMetadataRegistry: REGISTRY,
    sipaFactory: SIPA_FACTORY,
    l2SipaBroadcaster: AztecAddress.fromStringUnsafe(L2_PORTAL).toString(),
    depositSubsidyManager: SUBSIDY_MANAGER,
    withdrawalSubsidyManager: SUBSIDY_MANAGER,
    operationExecutor: OPERATION_EXECUTOR,
    fpcFunder: FPC_FUNDER,
  };
}

function l1Contracts(rollupAnswers: Record<string, unknown>): Record<string, FakeL1Contract> {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const portal: FakeL1Contract = {
    abi: OxidePortalAbi,
    answers: {
      POOL,
      UNDERLYING,
      ROLLUP,
      OUTBOX,
      INBOX,
      REGISTRY,
      FPC_FUNDER,
      FPC_FUNDING_CUT: 0n,
      ROLLUP_VERSION: 1n,
      $initialized: true,
      $frozen: false,
      $l2Portal: L2_PORTAL,
    },
  };
  const contracts: Record<string, FakeL1Contract> = {
    [CURRENT_PORTAL]: portal,
    [POOL]: { abi: PoolAbi, answers: { ROLLUP, OUTBOX } },
    [ROLLUP]: { abi: RollupArtifact.contractAbi, answers: { getVersion: 1n, getEpochDuration: 32n, ...rollupAnswers } },
    [UNDERLYING]: { abi: TestERC20Abi, answers: { decimals: 18, balanceOf: 0n } },
    [SIPA_FACTORY]: {
      abi: SIPAFactoryAbi,
      answers: {
        depositSIPAImplementation: SIPA_IMPLEMENTATION,
        registrationSIPAImplementation: SIPA_IMPLEMENTATION,
        implementationFor: SIPA_IMPLEMENTATION,
      },
    },
    [REGISTRY]: { abi: AccountMetadataRegistryAbi, answers: {} },
    [SUBSIDY_MANAGER]: { abi: [...DepositSubsidyManagerAbi, ...WithdrawalSubsidyManagerAbi], answers: {} },
    [FPC_FUNDER]: { abi: IFPCFunderAbi, answers: { inputToken: UNDERLYING } },
    [OPERATION_EXECUTOR]: { abi: OperationExecutorAbi, answers: { execute: REVERT } },
    [PRICE_FEED]: { abi: MockV3AggregatorAbi, answers: { latestRoundData: [1n, 2_000n * 10n ** 8n, now, now, 1n] } },
  };
  for (let i = 0; i < 64; i++) {
    contracts[address(0x1000 + i)] = portal;
  }
  return contracts;
}

export async function bootRelayer(options: RelayerBootOptions): Promise<BootedRelayer> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-node-diagnostics-'));
  const previousEnv = { key: process.env[PRIVATE_KEY_ENV_VAR], otel: process.env.OTEL_SDK_DISABLED };
  const servers: { stop(): Promise<void> }[] = [];
  const release = async () => {
    for (const server of servers.reverse()) {
      await server.stop().catch(() => undefined);
    }
    servers.length = 0;
    restoreEnv(previousEnv);
    await rm(dir, { recursive: true, force: true });
  };
  try {
    const manifestPath = path.join(dir, 'manifest.v4.json');
    const historical = Array.from({ length: options.historicalCount }, (_, i) =>
      manifestEntry(`historical-${i + 1}`, address(0x1000 + i)),
    );
    await writeFile(
      manifestPath,
      JSON.stringify({ schemaVersion: '4', deployments: [manifestEntry('current', CURRENT_PORTAL), ...historical] }),
    );
    const sdnServer: Server = createServer((_, res) => res.end(SDN_FIXTURE));
    await new Promise<void>(resolve => sdnServer.listen(0, '127.0.0.1', resolve));
    servers.push({
      stop: () => new Promise<void>((resolve, reject) => sdnServer.close(err => (err ? reject(err) : resolve()))),
    });
    const sdnPort = (sdnServer.address() as { port: number }).port;
    const l1 = await startFakeL1Rpc({ contracts: l1Contracts(options.rollupAnswers ?? {}) });
    servers.push(l1);

    process.env[PRIVATE_KEY_ENV_VAR] = THROWAWAY_PRIVATE_KEY;
    process.env.OTEL_SDK_DISABLED = 'true';

    const config: RunConfig = {
      deploymentEnvManifestUrl: manifestPath,
      portal: EthAddress.fromString(CURRENT_PORTAL),
      readL1RpcUrl: l1.url,
      flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
      aztecNodeUrl: options.aztecNodeUrl,
      aztecNodeApiKey: options.aztecNodeApiKey,
      modes: options.modes,
      signer: { backend: 'env', privateKeyEnvVar: PRIVATE_KEY_ENV_VAR },
      state: { backend: 'sqlite', sqlitePath: path.join(dir, 'state-{portal}.sqlite') },
      resolverScope: 'allowlist',
      resolverAllowlist: [],
      workerId: 'node-diagnostics',
      leaseTtlMs: 30_000,
      depositPollIntervalMs: options.depositPollIntervalMs ?? DEFAULT_DEPOSIT_POLL_INTERVAL_MS,
      l1OperationsPollIntervalMs: options.l1OperationsPollIntervalMs,
      withdrawalPollIntervalMs: options.withdrawalPollIntervalMs,
      fpcFundingPollIntervalMs: options.fpcFundingPollIntervalMs,
      sdnUrl: `http://127.0.0.1:${sdnPort}/SDN.XML`,
      disableSubmission: false,
      allowUnprofitable: true,
      depositSubmission: { minProfit: 0n, retryBackoffMs: 0, batchSize: 10 },
      l1OperationsSubmission: { retryBackoffMs: 0, maxRetries: 3 },
    };

    const shutdown = new AbortController();
    const state = { failure: undefined as unknown };
    const relayer = runRelayer(config, { shutdownSignal: shutdown.signal, teeSigner: fakeTeeSigner() }).catch(
      (err: unknown) => {
        state.failure = err;
      },
    );

    return {
      l1,
      portals: [CURRENT_PORTAL, ...historical.map(entry => entry.portal)],
      failure: () => state.failure,
      stop: async () => {
        try {
          shutdown.abort();
          await relayer;
        } finally {
          await release();
        }
      },
    };
  } catch (err) {
    await release();
    throw err;
  }
}

function restoreEnv(previous: { key: string | undefined; otel: string | undefined }): void {
  if (previous.key === undefined) {
    delete process.env[PRIVATE_KEY_ENV_VAR];
  } else {
    process.env[PRIVATE_KEY_ENV_VAR] = previous.key;
  }
  if (previous.otel === undefined) {
    delete process.env.OTEL_SDK_DISABLED;
  } else {
    process.env.OTEL_SDK_DISABLED = previous.otel;
  }
}
