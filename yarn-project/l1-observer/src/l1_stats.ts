import { OxidePortalAbi } from '@oxide/l1-contracts/abis/OxidePortal.js';

import { type Address, type PublicClient, erc20Abi, getAddress, getContractAddress, parseAbi } from 'viem';

import {
  type DeploymentManifest,
  distinctAddresses,
  manifestChainId,
  portalAddresses,
  singleAddress,
} from './deployment_manifest.js';

const TOKEN_DUST_DECIMAL_PLACES = 6;
const TOKEN_SYMBOL_PATTERN = /^[A-Za-z0-9._-]{1,16}$/;
const PORTAL_STATUS_ABI = parseAbi(['function $frozen() view returns (bool)']);
const FPC_FUNDER_ABI = parseAbi(['function quoteBalanceAndBounty() view returns (uint256 balance, uint256 bounty)']);

export interface L1Stats {
  portalBalance: bigint;
  blockNumber: bigint;
  decimals: number;
  depositSubsidyBalance: bigint;
  deployedAccountCount: number;
  deployedSipaCount: number;
  fpcFunderBalance: bigint;
  fpcFunderBounty: bigint;
  frozenPortalCount: number;
  portalCount: number;
  proverSubsidyBalance: bigint;
  tokenSymbol: string;
  withdrawalSubsidyBalance: bigint;
}

export async function readL1Stats(client: PublicClient, manifest: DeploymentManifest): Promise<L1Stats> {
  const token = singleAddress(manifest, 'token');
  const chainId = manifestChainId(manifest);
  const [actualChainId, blockNumber] = await Promise.all([client.getChainId(), client.getBlockNumber()]);
  assertChainId(actualChainId, chainId);
  const portals = portalAddresses(manifest);
  const snapshot = await readSnapshot({ client, manifest, portals, token, blockNumber });
  const { decimals, symbol } = snapshot.tokenMetadata;
  return {
    portalBalance: excludeTokenDust(snapshot.portalBalance, decimals),
    blockNumber,
    decimals,
    depositSubsidyBalance: excludeTokenDust(snapshot.reserves.deposit, decimals),
    deployedAccountCount: snapshot.deployedAccountCount,
    deployedSipaCount: snapshot.deployedSipaCount,
    fpcFunderBalance: excludeTokenDust(snapshot.fpc.balance, decimals),
    fpcFunderBounty: excludeTokenDust(snapshot.fpc.bounty, decimals),
    frozenPortalCount: snapshot.frozenPortalCount,
    portalCount: portals.length,
    proverSubsidyBalance: excludeTokenDust(snapshot.reserves.prover, decimals),
    tokenSymbol: symbol,
    withdrawalSubsidyBalance: excludeTokenDust(snapshot.reserves.withdrawal, decimals),
  };
}

async function readSnapshot(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  portals: Address[];
  token: Address;
  blockNumber: bigint;
}) {
  const { client, manifest, portals, token, blockNumber } = args;
  const [portalBalance, tokenMetadata, deployedSipaCount, deployedAccountCount, frozenPortalCount, reserves, fpc] =
    await Promise.all([
      readPortalBalanceSum({ client, portals, token, blockNumber }),
      readTokenMetadata({ client, token, blockNumber }),
      readDeployedCount({ client, factories: distinctAddresses(manifest, 'sipaFactory'), blockNumber }),
      readDeployedCount({ client, factories: distinctAddresses(manifest, 'accountFactory'), blockNumber }),
      readFrozenPortalCount(client, portals, blockNumber),
      readSubsidyReserves({ client, token, manifest, blockNumber }),
      readFpcFunding({ client, token, funders: distinctAddresses(manifest, 'fpcFunder'), blockNumber }),
    ]);
  return { portalBalance, tokenMetadata, deployedSipaCount, deployedAccountCount, frozenPortalCount, reserves, fpc };
}

function assertChainId(actualChainId: number, expectedChainId: number): void {
  if (actualChainId !== expectedChainId) {
    throw new Error(`L1 RPC chain ID ${actualChainId} does not match manifest chain ID ${expectedChainId}`);
  }
}

async function readPortalBalanceSum(args: {
  client: PublicClient;
  portals: Address[];
  token: Address;
  blockNumber: bigint;
}): Promise<bigint> {
  const balances = await Promise.all(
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
      return balance;
    }),
  );
  return sum(balances);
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
  manifest: DeploymentManifest;
  blockNumber: bigint;
}): Promise<{ deposit: bigint; withdrawal: bigint; prover: bigint }> {
  const [deposit, withdrawal, prover] = await Promise.all([
    readTokenBalanceSum({ ...args, holders: distinctAddresses(args.manifest, 'depositSubsidyManager') }),
    readTokenBalanceSum({ ...args, holders: distinctAddresses(args.manifest, 'withdrawalSubsidy') }),
    readTokenBalanceSum({ ...args, holders: distinctAddresses(args.manifest, 'proverSubsidy') }),
  ]);
  return { deposit, withdrawal, prover };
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

async function readDeployedCount(args: {
  client: PublicClient;
  factories: Address[];
  blockNumber: bigint;
}): Promise<number> {
  const counts = await Promise.all(
    args.factories.map(async factory => {
      const { client, blockNumber } = args;
      const nonce = await client.getTransactionCount({ address: factory, blockNumber });
      if (nonce === 0) {
        throw new Error(`factory ${factory} has nonce 0 at block ${blockNumber} and holds no contract`);
      }
      return nonce - (await readInitialNonce({ client, factory, blockNumber, nonce }));
    }),
  );
  return counts.reduce((total, count) => total + count, 0);
}

async function readInitialNonce(args: {
  client: PublicClient;
  factory: Address;
  blockNumber: bigint;
  nonce: number;
}): Promise<number> {
  let initialNonce = 1;
  while (initialNonce < args.nonce) {
    const address = getContractAddress({ from: args.factory, nonce: BigInt(initialNonce), opcode: 'CREATE' });
    const code = await args.client.getCode({ address, blockNumber: args.blockNumber });
    if (code === undefined || code === '0x') {
      return initialNonce;
    }
    initialNonce += 1;
  }
  return initialNonce;
}
