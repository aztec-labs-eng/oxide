import { OxidePortalAbi } from '@oxide/l1-contracts/abis/OxidePortal.js';

import { type Address, type PublicClient, erc20Abi, getAddress } from 'viem';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const SIPA_FACTORY_INITIAL_NONCE = 3;
const ACCOUNT_FACTORY_INITIAL_NONCE = 2;
const TOKEN_DUST_DECIMAL_PLACES = 6;
const TOKEN_SYMBOL_PATTERN = /^[A-Za-z0-9._-]{1,16}$/;

export interface DeploymentManifest {
  schemaVersion: string;
  shared: { chainId: string; token: string; sipaFactory: string; accountFactory: string };
  versions: Record<string, { current: PortalDeployment; history: PortalDeployment[] }>;
}

interface PortalDeployment {
  portal: string;
}

export interface L1Stats {
  activePortalBalance: bigint;
  retiredPortalBalance: bigint;
  totalPortalBalance: bigint;
  blockNumber: bigint;
  decimals: number;
  deployedAccountCount: number;
  deployedSipaCount: number;
  portalCount: number;
  tokenSymbol: string;
}

export async function readL1Stats(client: PublicClient, manifest: DeploymentManifest): Promise<L1Stats> {
  const { accountFactory, chainId, sipaFactory, token } = parseSharedConfig(manifest);
  const [actualChainId, blockNumber] = await Promise.all([client.getChainId(), client.getBlockNumber()]);
  assertChainId(actualChainId, chainId);
  const portals = portalAddresses(manifest);
  const allPortals = [...portals.active, ...portals.retired];
  const [balances, tokenMetadata, deployedSipaCount, deployedAccountCount] = await Promise.all([
    readPortalBalances({ client, portals: allPortals, token, blockNumber }),
    readTokenMetadata({ client, token, blockNumber }),
    readCreatedCount({ client, factory: sipaFactory, blockNumber, initialNonce: SIPA_FACTORY_INITIAL_NONCE }),
    readCreatedCount({ client, factory: accountFactory, blockNumber, initialNonce: ACCOUNT_FACTORY_INITIAL_NONCE }),
  ]);
  const activePortalBalance = excludeTokenDust(sumBalances(portals.active, balances), tokenMetadata.decimals);
  const retiredPortalBalance = excludeTokenDust(sumBalances(portals.retired, balances), tokenMetadata.decimals);
  return {
    activePortalBalance,
    retiredPortalBalance,
    totalPortalBalance: activePortalBalance + retiredPortalBalance,
    blockNumber,
    decimals: tokenMetadata.decimals,
    deployedAccountCount,
    deployedSipaCount,
    portalCount: allPortals.length,
    tokenSymbol: tokenMetadata.symbol,
  };
}

function parseSharedConfig(manifest: DeploymentManifest): {
  accountFactory: Address;
  chainId: number;
  sipaFactory: Address;
  token: Address;
} {
  const chainId = Number(manifest.shared.chainId);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error(`invalid manifest chain ID: ${manifest.shared.chainId}`);
  }
  return {
    accountFactory: nonZeroAddress(manifest.shared.accountFactory, 'account factory'),
    chainId,
    sipaFactory: nonZeroAddress(manifest.shared.sipaFactory, 'SIPA factory'),
    token: nonZeroAddress(manifest.shared.token, 'token'),
  };
}

function assertChainId(actualChainId: number, expectedChainId: number): void {
  if (actualChainId !== expectedChainId) {
    throw new Error(`L1 RPC chain ID ${actualChainId} does not match manifest chain ID ${expectedChainId}`);
  }
}

function portalAddresses(manifest: DeploymentManifest): { active: Address[]; retired: Address[] } {
  const active = new Set<Address>();
  const historical = new Set<Address>();
  for (const version of Object.values(manifest.versions)) {
    active.add(address(version.current.portal));
    for (const deployment of version.history) {
      historical.add(address(deployment.portal));
    }
  }
  active.delete(ZERO_ADDRESS);
  historical.delete(ZERO_ADDRESS);
  for (const portal of active) {
    historical.delete(portal);
  }
  return { active: [...active], retired: [...historical] };
}

function address(value: string): Address {
  return getAddress(value);
}

function nonZeroAddress(value: string, name: string): Address {
  const parsed = address(value);
  if (parsed === ZERO_ADDRESS) {
    throw new Error(`manifest ${name} is the zero address`);
  }
  return parsed;
}

async function readPortalBalances(args: {
  client: PublicClient;
  portals: Address[];
  token: Address;
  blockNumber: bigint;
}): Promise<Map<Address, bigint>> {
  const entries = await Promise.all(
    args.portals.map(async portal => {
      const [underlying, balance] = await Promise.all([
        args.client.readContract({
          address: portal,
          abi: OxidePortalAbi,
          functionName: 'UNDERLYING',
          blockNumber: args.blockNumber,
        }),
        args.client.readContract({
          address: args.token,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [portal],
          blockNumber: args.blockNumber,
        }),
      ]);
      if (getAddress(underlying) !== args.token) {
        throw new Error(`portal ${portal} has an underlying token that does not match the manifest`);
      }
      return [portal, balance] as const;
    }),
  );
  return new Map(entries);
}

function sumBalances(portals: Address[], balances: Map<Address, bigint>): bigint {
  return portals.reduce((total, portal) => total + balances.get(portal)!, 0n);
}

async function readTokenMetadata(args: {
  client: PublicClient;
  token: Address;
  blockNumber: bigint;
}): Promise<{ decimals: number; symbol: string }> {
  const [decimals, symbol] = await Promise.all([
    args.client.readContract({
      address: args.token,
      abi: erc20Abi,
      functionName: 'decimals',
      blockNumber: args.blockNumber,
    }),
    readTokenSymbol(args),
  ]);
  return { decimals: Number(decimals), symbol };
}

async function readTokenSymbol(args: { client: PublicClient; token: Address; blockNumber: bigint }): Promise<string> {
  try {
    const symbol = await args.client.readContract({
      address: args.token,
      abi: erc20Abi,
      functionName: 'symbol',
      blockNumber: args.blockNumber,
    });
    const normalized = symbol.trim();
    return TOKEN_SYMBOL_PATTERN.test(normalized) ? normalized : args.token;
  } catch {
    return args.token;
  }
}

function excludeTokenDust(amount: bigint, decimals: number): bigint {
  const thresholdExponent = Math.max(decimals - TOKEN_DUST_DECIMAL_PLACES, 0);
  const threshold = 10n ** BigInt(thresholdExponent);
  return amount < threshold ? 0n : amount;
}

async function readCreatedCount(args: {
  client: PublicClient;
  factory: Address;
  blockNumber: bigint;
  initialNonce: number;
}): Promise<number> {
  const nonce = await args.client.getTransactionCount({ address: args.factory, blockNumber: args.blockNumber });
  if (nonce < args.initialNonce) {
    throw new Error(`factory ${args.factory} has nonce ${nonce}, below expected initial nonce ${args.initialNonce}`);
  }
  return nonce - args.initialNonce;
}
