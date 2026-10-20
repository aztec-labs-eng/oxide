import { type Address, type PublicClient, erc20Abi, getAddress, getContractAddress, parseAbi } from 'viem';

import {
  type DeploymentManifest,
  type PortalTokens,
  defaultToken,
  distinctAddresses,
  manifestChainId,
  portalAddresses,
  portalToken,
} from './deployment_manifest.js';

const TOKEN_DUST_DECIMAL_PLACES = 6;
const TOKEN_SYMBOL_PATTERN = /^[A-Za-z0-9._-]{1,16}$/;
const PORTAL_STATUS_ABI = parseAbi(['function $frozen() view returns (bool)']);
const TOKEN_HOLDER_ABI = parseAbi(['function TOKEN() view returns (address)']);
const FPC_FUNDER_ABI = parseAbi([
  'function inputToken() view returns (address)',
  'function quoteBalanceAndBounty() view returns (uint256 balance, uint256 bounty)',
]);

type AmountsByToken = Map<Address, bigint>;

export interface L1TokenStats {
  address: Address;
  decimals: number;
  symbol: string;
  portalBalance?: bigint;
  depositSubsidyBalance?: bigint;
  withdrawalSubsidyBalance?: bigint;
  proverSubsidyBalance?: bigint;
  fpcFunderBalance?: bigint;
  fpcFunderBounty?: bigint;
}

export interface L1Stats {
  blockNumber: bigint;
  baseFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  deployedAccountCount: number;
  deployedSipaCount: number;
  frozenPortalCount: number;
  portalCount: number;
  tokens: L1TokenStats[];
}

export async function readL1Stats(
  client: PublicClient,
  manifest: DeploymentManifest,
  portalTokens: PortalTokens = new Map(manifest.deployments.map(deployment => [deployment.portal, deployment.token])),
): Promise<L1Stats> {
  const chainId = manifestChainId(manifest);
  const [actualChainId, blockNumber] = await Promise.all([client.getChainId(), client.getBlockNumber()]);
  assertChainId(actualChainId, chainId);
  const portals = portalAddresses(manifest);
  const snapshot = await readSnapshot({ client, manifest, portalTokens, portals, blockNumber });
  const addresses = distinctTokens(
    defaultToken(manifest),
    snapshot.portalBalances,
    snapshot.reserves.deposit,
    snapshot.reserves.withdrawal,
    snapshot.reserves.prover,
    snapshot.fpc.balance,
    snapshot.fpc.bounty,
  );
  const metadata = await Promise.all(
    addresses.map(address => readTokenMetadata({ client, token: address, blockNumber })),
  );
  return {
    blockNumber,
    ...snapshot.fees,
    deployedAccountCount: snapshot.deployedAccountCount,
    deployedSipaCount: snapshot.deployedSipaCount,
    frozenPortalCount: snapshot.frozenPortalCount,
    portalCount: portals.length,
    tokens: metadata.map(token => ({
      ...token,
      portalBalance: tokenAmount(snapshot.portalBalances, token.address, token.decimals),
      depositSubsidyBalance: tokenAmount(snapshot.reserves.deposit, token.address, token.decimals),
      withdrawalSubsidyBalance: tokenAmount(snapshot.reserves.withdrawal, token.address, token.decimals),
      proverSubsidyBalance: tokenAmount(snapshot.reserves.prover, token.address, token.decimals),
      fpcFunderBalance: tokenAmount(snapshot.fpc.balance, token.address, token.decimals),
      fpcFunderBounty: tokenAmount(snapshot.fpc.bounty, token.address, token.decimals),
    })),
  };
}

async function readSnapshot(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  portalTokens: PortalTokens;
  portals: Address[];
  blockNumber: bigint;
}) {
  const { client, manifest, portalTokens, portals, blockNumber } = args;
  const [portalBalances, deployedSipaCount, deployedAccountCount, frozenPortalCount, reserves, fpc, fees] =
    await Promise.all([
      readBalancesByToken({
        client,
        holders: portals.map(portal => ({ holder: portal, token: portalToken(portalTokens, portal) })),
        blockNumber,
      }),
      readDeployedCount({ client, factories: distinctAddresses(manifest, 'sipaFactory'), blockNumber }),
      readDeployedCount({ client, factories: distinctAddresses(manifest, 'accountFactory'), blockNumber }),
      readFrozenPortalCount(client, portals, blockNumber),
      readSubsidyReserves({ client, manifest, blockNumber }),
      readFpcFunding({ client, funders: distinctAddresses(manifest, 'fpcFunder'), blockNumber }),
      readNetworkFees(client, blockNumber),
    ]);
  return { portalBalances, deployedSipaCount, deployedAccountCount, frozenPortalCount, reserves, fpc, fees };
}

async function readNetworkFees(
  client: PublicClient,
  blockNumber: bigint,
): Promise<{ baseFeePerGas?: bigint; maxPriorityFeePerGas?: bigint }> {
  const [baseFeePerGas, maxPriorityFeePerGas] = await Promise.all([
    client.getBlock({ blockNumber }).then(
      block => block.baseFeePerGas ?? undefined,
      () => undefined,
    ),
    client.estimateMaxPriorityFeePerGas().catch(() => undefined),
  ]);
  return { baseFeePerGas, maxPriorityFeePerGas };
}

function assertChainId(actualChainId: number, expectedChainId: number): void {
  if (actualChainId !== expectedChainId) {
    throw new Error(`L1 RPC chain ID ${actualChainId} does not match manifest chain ID ${expectedChainId}`);
  }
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
  manifest: DeploymentManifest;
  blockNumber: bigint;
}): Promise<{ deposit: AmountsByToken; withdrawal: AmountsByToken; prover: AmountsByToken }> {
  const [deposit, withdrawal, prover] = await Promise.all([
    readContractTokenBalances({ ...args, holders: distinctAddresses(args.manifest, 'depositSubsidy') }),
    readContractTokenBalances({ ...args, holders: distinctAddresses(args.manifest, 'withdrawalSubsidy') }),
    readContractTokenBalances({ ...args, holders: distinctAddresses(args.manifest, 'proverSubsidy') }),
  ]);
  return { deposit, withdrawal, prover };
}

async function readContractTokenBalances(args: {
  client: PublicClient;
  holders: Address[];
  blockNumber: bigint;
}): Promise<AmountsByToken> {
  const tokens = await Promise.all(
    args.holders.map(holder =>
      args.client.readContract({
        address: holder,
        abi: TOKEN_HOLDER_ABI,
        functionName: 'TOKEN',
        blockNumber: args.blockNumber,
      }),
    ),
  );
  return readBalancesByToken({
    ...args,
    holders: args.holders.map((holder, index) => ({ holder, token: getAddress(tokens[index]) })),
  });
}

async function readBalancesByToken(args: {
  client: PublicClient;
  holders: Array<{ holder: Address; token: Address }>;
  blockNumber: bigint;
}): Promise<AmountsByToken> {
  const unique = new Map(args.holders.map(source => [`${source.holder}:${source.token}`.toLowerCase(), source]));
  const sources = [...unique.values()];
  const balances = await Promise.all(
    sources.map(source =>
      args.client.readContract({
        address: source.token,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [source.holder],
        blockNumber: args.blockNumber,
      }),
    ),
  );
  const totals: AmountsByToken = new Map();
  sources.forEach((source, index) => addAmount(totals, source.token, balances[index]));
  return totals;
}

async function readFpcFunding(args: {
  client: PublicClient;
  funders: Address[];
  blockNumber: bigint;
}): Promise<{ balance: AmountsByToken; bounty: AmountsByToken }> {
  const quotes = await Promise.all(
    args.funders.map(async funder => {
      const token = getAddress(
        await args.client.readContract({
          address: funder,
          abi: FPC_FUNDER_ABI,
          functionName: 'inputToken',
          blockNumber: args.blockNumber,
        }),
      );
      const [balance, bounty] = await Promise.all([
        args.client.readContract({
          address: token,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [funder],
          blockNumber: args.blockNumber,
        }),
        readFpcBounty(args.client, funder, args.blockNumber),
      ]);
      return { token, balance, bounty };
    }),
  );
  const balance: AmountsByToken = new Map();
  const bounty: AmountsByToken = new Map();
  quotes.forEach(quote => {
    addAmount(balance, quote.token, quote.balance);
    addAmount(bounty, quote.token, quote.bounty);
  });
  return { balance, bounty };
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

function addAmount(amounts: AmountsByToken, token: Address, amount: bigint): void {
  amounts.set(token, (amounts.get(token) ?? 0n) + amount);
}

function distinctTokens(first: Address, ...amounts: AmountsByToken[]): Address[] {
  return [...new Set([first, ...amounts.flatMap(values => [...values.keys()])])];
}

function tokenAmount(amounts: AmountsByToken, token: Address, decimals: number): bigint | undefined {
  const amount = amounts.get(token);
  return amount === undefined ? undefined : excludeTokenDust(amount, decimals);
}

async function readTokenMetadata(args: {
  client: PublicClient;
  token: Address;
  blockNumber: bigint;
}): Promise<{ address: Address; decimals: number; symbol: string }> {
  const [decimals, symbol] = await Promise.all([
    args.client.readContract({
      address: args.token,
      abi: erc20Abi,
      functionName: 'decimals',
      blockNumber: args.blockNumber,
    }),
    readTokenSymbol(args),
  ]);
  return { address: args.token, decimals: Number(decimals), symbol };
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
