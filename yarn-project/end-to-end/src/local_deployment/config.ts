import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Address, Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';

function repositoryRoot(): string {
  let directory = path.dirname(fileURLToPath(import.meta.url));
  while (!existsSync(path.join(directory, 'yarn-project/package.json'))) {
    const parent = path.dirname(directory);
    if (parent === directory) {
      throw new Error('Cannot find the Oxide workspace root');
    }
    directory = parent;
  }
  return directory;
}

export const ROOT = repositoryRoot();
export const DATA = path.join(ROOT, '.context/local-deployment');
export const MNEMONIC = 'test test test test test test test test test test test junk';
export const L1_RPC = 'http://127.0.0.1:8545';
export const NODE_RPC = 'http://127.0.0.1:8080';
export const TEE_RPC = 'http://127.0.0.1:8082/rpc';
export const RESOLVER_RPC = 'http://127.0.0.1:8081';
export const DOCKER_L1_RPC = 'http://host.docker.internal:8545';
export const DOCKER_NODE_RPC = 'http://host.docker.internal:8080';
export const LOCAL_SEEDS_ROOT = path.join(ROOT, 'environments/deployments/seeds/local');
export function loadRuntimeConfig(env: NodeJS.ProcessEnv = process.env) {
  const integer = (name: string, fallback: number) => {
    const value = env[name] ?? String(fallback);
    if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) {
      throw new Error(`${name} must be a positive integer`);
    }
    return Number(value);
  };
  const balance = (name: string, fallback: string) => {
    const value = env[name] ?? fallback;
    if (!/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value)) {
      throw new Error(`${name} must be a non-negative token amount`);
    }
    return value;
  };
  const forkBlock = env.OXIDE_LOCAL_FORK_BLOCK || undefined;
  if (forkBlock && !/^[1-9][0-9]*$/.test(forkBlock)) {
    throw new Error('OXIDE_LOCAL_FORK_BLOCK must be a positive integer');
  }
  const timing = {
    ethereumSlotDuration: integer('OXIDE_LOCAL_L1_BLOCK_TIME', 1),
    aztecSlotDuration: integer('OXIDE_LOCAL_AZTEC_SLOT_TIME', 8),
    aztecEpochDuration: integer('OXIDE_LOCAL_EPOCH_SLOTS', 4),
    aztecProofSubmissionEpochs: integer('OXIDE_LOCAL_PROOF_EPOCHS', 32),
  };
  if (timing.aztecSlotDuration % timing.ethereumSlotDuration !== 0) {
    throw new Error('Aztec slots must contain a whole number of L1 blocks');
  }
  const rpcEnv = env.OXIDE_LOCAL_FORK_RPC_ENV ?? 'ETH_MAINNET_RPC';
  if (!/^[A-Z_][A-Z0-9_]*$/.test(rpcEnv)) {
    throw new Error('OXIDE_LOCAL_FORK_RPC_ENV must name an environment variable');
  }
  return {
    seedsDirectory: path.resolve(ROOT, env.OXIDE_LOCAL_SEEDS_DIR ?? path.join(LOCAL_SEEDS_ROOT, 'default')),
    forkBlock,
    rpcEnv,
    timing,
    funding: {
      owner: balance('OXIDE_LOCAL_OWNER_BALANCE', '1000'),
      depositSubsidy: balance('OXIDE_LOCAL_DEPOSIT_SUBSIDY_BALANCE', '1000'),
      withdrawalSubsidy: balance('OXIDE_LOCAL_WITHDRAWAL_SUBSIDY_BALANCE', '1000'),
      featureSubsidy: balance('OXIDE_LOCAL_FEATURE_SUBSIDY_BALANCE', '1000'),
      feeJuice: balance('OXIDE_LOCAL_FEE_JUICE_BALANCE', '10000'),
    },
  };
}

export type LocalRuntimeConfig = ReturnType<typeof loadRuntimeConfig>;

export function devKey(index: number): Hex {
  const key = mnemonicToAccount(MNEMONIC, { addressIndex: index }).getHdKey().privateKey;
  if (!key) {
    throw new Error('Cannot derive the development account');
  }
  return `0x${Buffer.from(key).toString('hex')}`;
}

export interface BridgeSeed {
  claimFpc: { classId: string; passwordHash: string; salt: string };
  deployment: {
    underlyingAddress: Address;
    underlyingCodeHash: Hex;
    txAmountCap: string;
    rate: string;
    globalLimit: string;
    withdrawalPriceFeedAddress: Address;
    withdrawalPriceFeedCodeHash: Hex;
    withdrawalFee: string;
    withdrawalSubsidyEnabled: boolean;
  };
  policies: {
    deposits: { targetRelayerProfit: string; maxSubsidyPerOperation: string; minCreditedAmount: string };
    pricing: {
      withdrawalSubsidyStartPriceWei: string;
      refundSubsidyStartPriceWei: string;
      maxSubsidyPerWithdrawal: string;
      maxSubsidyPerRefund: string;
      subsidyPerProverClaim: string;
    };
  };
  token: { name: string; symbol: string; decimals: number };
}

export async function rpc(url: string, method: string, params: unknown[] = []): Promise<unknown> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(30_000),
  });
  const result = (await response.json()) as { result?: unknown; error?: { message: string } };
  if (!response.ok || result.error) {
    throw new Error(`${method} failed: ${result.error?.message ?? response.status}`);
  }
  return result.result;
}

export async function assertFork(): Promise<void> {
  const version = await rpc(L1_RPC, 'web3_clientVersion');
  const chain = await rpc(L1_RPC, 'eth_chainId');
  if (typeof version !== 'string' || !/^anvil\//i.test(version) || chain !== '0x1') {
    throw new Error('Local deployment requires Anvil on 127.0.0.1:8545 with chain ID 1');
  }
}
