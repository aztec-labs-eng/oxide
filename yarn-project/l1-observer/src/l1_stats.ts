import { OxidePortalAbi } from '@oxide/l1-contracts/abis/OxidePortal.js';

import { type Address, type PublicClient, erc20Abi, getAddress, parseAbi } from 'viem';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const SIPA_FACTORY_INITIAL_NONCE = 3;
const ACCOUNT_FACTORY_INITIAL_NONCE = 2;
const TOKEN_DUST_DECIMAL_PLACES = 6;
const TOKEN_SYMBOL_PATTERN = /^[A-Za-z0-9._-]{1,16}$/;
const PORTAL_STATUS_ABI = parseAbi(['function $frozen() view returns (bool)']);
const FPC_FUNDER_ABI = parseAbi(['function quoteBalanceAndBounty() view returns (uint256 balance, uint256 bounty)']);

export interface DeploymentManifest {
  schemaVersion: string;
  shared: { chainId: string; token: string; sipaFactory: string; accountFactory: string; accountRegistry: string };
  versions: Record<string, { current: PortalDeployment; history: PortalDeployment[] }>;
}

interface PortalDeployment {
  portal: string;
  depositSubsidyManager?: string;
  withdrawalSubsidyManager?: string;
  fpcFunder?: string;
}

export interface L1Stats {
  activePortalBalance: bigint;
  retiredPortalBalance: bigint;
  totalPortalBalance: bigint;
  blockNumber: bigint;
  decimals: number;
  depositSubsidyBalance: bigint;
  deployedAccountCount: number;
  deployedSipaCount: number;
  fpcFunderBalance: bigint;
  fpcFunderBounty: bigint;
  frozenPortalCount: number;
  portalCount: number;
  tokenSymbol: string;
  withdrawalSubsidyBalance: bigint;
}

export async function readL1Stats(client: PublicClient, manifest: DeploymentManifest): Promise<L1Stats> {
  const { accountFactory, chainId, sipaFactory, token } = parseSharedConfig(manifest);
  const [actualChainId, blockNumber] = await Promise.all([client.getChainId(), client.getBlockNumber()]);
  assertChainId(actualChainId, chainId);
  const portals = portalAddresses(manifest);
  const { allPortals, current } = observationTargets(manifest, portals);
  const [balances, tokenMetadata, deployedSipaCount, deployedAccountCount, frozenPortalCount, reserves, fpc] =
    await Promise.all([
      readPortalBalances({ client, portals: allPortals, token, blockNumber }),
      readTokenMetadata({ client, token, blockNumber }),
      readCreatedCount({ client, factory: sipaFactory, blockNumber, initialNonce: SIPA_FACTORY_INITIAL_NONCE }),
      readCreatedCount({ client, factory: accountFactory, blockNumber, initialNonce: ACCOUNT_FACTORY_INITIAL_NONCE }),
      readFrozenPortalCount(client, portals.active, blockNumber),
      readSubsidyReserves({ client, token, deployments: current, blockNumber }),
      readFpcFunding({
        client,
        token,
        funders: uniqueAddresses(current.map(deployment => deployment.fpcFunder)),
        blockNumber,
      }),
    ]);
  const activePortalBalance = excludeTokenDust(sumBalances(portals.active, balances), tokenMetadata.decimals);
  const retiredPortalBalance = excludeTokenDust(sumBalances(portals.retired, balances), tokenMetadata.decimals);
  return {
    activePortalBalance,
    retiredPortalBalance,
    totalPortalBalance: activePortalBalance + retiredPortalBalance,
    blockNumber,
    decimals: tokenMetadata.decimals,
    depositSubsidyBalance: excludeTokenDust(reserves.deposit, tokenMetadata.decimals),
    deployedAccountCount,
    deployedSipaCount,
    fpcFunderBalance: excludeTokenDust(fpc.balance, tokenMetadata.decimals),
    fpcFunderBounty: excludeTokenDust(fpc.bounty, tokenMetadata.decimals),
    frozenPortalCount,
    portalCount: allPortals.length,
    tokenSymbol: tokenMetadata.symbol,
    withdrawalSubsidyBalance: excludeTokenDust(reserves.withdrawal, tokenMetadata.decimals),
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

function observationTargets(
  manifest: DeploymentManifest,
  portals: { active: Address[]; retired: Address[] },
): { allPortals: Address[]; current: PortalDeployment[] } {
  return {
    allPortals: [...portals.active, ...portals.retired],
    current: Object.values(manifest.versions).map(version => version.current),
  };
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

async function readFrozenPortalCount(client: PublicClient, portals: Address[], blockNumber: bigint): Promise<number> {
  const statuses = await Promise.all(
    portals.map(portal =>
      client.readContract({ address: portal, abi: PORTAL_STATUS_ABI, functionName: '$frozen', blockNumber }),
    ),
  );
  return statuses.filter(Boolean).length;
}

async function readSubsidyReserves(args: {
  client: PublicClient;
  token: Address;
  deployments: PortalDeployment[];
  blockNumber: bigint;
}): Promise<{ deposit: bigint; withdrawal: bigint }> {
  const [deposit, withdrawal] = await Promise.all([
    readTokenBalanceSum({
      ...args,
      holders: uniqueAddresses(args.deployments.map(d => d.depositSubsidyManager)),
    }),
    readTokenBalanceSum({
      ...args,
      holders: uniqueAddresses(args.deployments.map(d => d.withdrawalSubsidyManager)),
    }),
  ]);
  return { deposit, withdrawal };
}

async function readTokenBalanceSum(args: {
  client: PublicClient;
  token: Address;
  holders: Address[];
  blockNumber: bigint;
}): Promise<bigint> {
  const balances = await Promise.all(
    args.holders.map(holder =>
      args.client.readContract({
        address: args.token,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [holder],
        blockNumber: args.blockNumber,
      }),
    ),
  );
  return sum(balances);
}

async function readFpcFunding(args: {
  client: PublicClient;
  token: Address;
  funders: Address[];
  blockNumber: bigint;
}): Promise<{ balance: bigint; bounty: bigint }> {
  const quotes = await Promise.all(
    args.funders.map(funder =>
      Promise.all([
        args.client.readContract({
          address: args.token,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [funder],
          blockNumber: args.blockNumber,
        }),
        readFpcBounty(args.client, funder, args.blockNumber),
      ]),
    ),
  );
  return {
    balance: sum(quotes.map(([balance]) => balance)),
    bounty: sum(quotes.map(([, bounty]) => bounty)),
  };
}

async function readFpcBounty(client: PublicClient, funder: Address, blockNumber: bigint): Promise<bigint> {
  try {
    const [, bounty] = await client.readContract({
      address: funder,
      abi: FPC_FUNDER_ABI,
      functionName: 'quoteBalanceAndBounty',
      blockNumber,
    });
    return bounty;
  } catch {
    return 0n;
  }
}

function uniqueAddresses(values: Array<string | undefined>): Address[] {
  const addresses = new Set<Address>();
  for (const value of values) {
    if (value) {
      addresses.add(getAddress(value));
    }
  }
  addresses.delete(ZERO_ADDRESS);
  return [...addresses];
}

function sum(values: bigint[]): bigint {
  return values.reduce((total, value) => total + value, 0n);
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
