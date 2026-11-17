import { PlainWithdrawalSubsidyAbi } from '@oxide/l1-contracts/abis/PlainWithdrawalSubsidy.js';
import { StablecoinWithdrawalSubsidyAbi } from '@oxide/l1-contracts/abis/StablecoinWithdrawalSubsidy.js';

import { type Address, type PublicClient, erc20Abi, getAddress, getContractAddress, parseAbi } from 'viem';

import {
  type Deployment,
  type DeploymentManifest,
  type PortalTokens,
  defaultToken,
  distinctAddresses,
  distinctSIPAFactories,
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
const PLAIN_WITHDRAWAL_FLOWS = [0, 1, 2, 3] as const;

const BALANCE_HOLDERS = {
  portalBalance: 'portal',
  depositSubsidyBalance: 'depositSubsidy',
  withdrawalSubsidyBalance: 'withdrawalSubsidy',
  stablecoinWithdrawalSubsidyBalance: 'stablecoinWithdrawalSubsidy',
  proverSubsidyBalance: 'proverSubsidy',
  fpcFunderBalance: 'fpcFunder',
  fpcFunderBounty: 'fpcFunder',
} as const satisfies Record<string, keyof Deployment>;

type BalanceField = keyof typeof BALANCE_HOLDERS;
type Holdings = Map<Address, { token: Address; amount: bigint }>;
type HoldingsByField = Record<BalanceField, Holdings>;
type TokenMetadata = { address: Address; decimals: number; symbol: string };

const BALANCE_FIELDS = Object.keys(BALANCE_HOLDERS) as BalanceField[];

export type L1TokenBalances = Partial<Record<BalanceField, bigint>>;

export type L1TokenStats = TokenMetadata & L1TokenBalances;

export type L1LabelTokenStats = L1TokenStats & { label: string };

export interface L1Stats {
  blockNumber: bigint;
  baseFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  deployedAccountCount: number;
  deployedSipaCount: number;
  frozenPortalCount: number;
  portalCount: number;
  tokens: L1TokenStats[];
  labels: L1LabelTokenStats[];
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
  const addresses = [...new Set([defaultToken(manifest), ...heldTokens(snapshot.holdings)])];
  const metadata = await Promise.all(
    addresses.map(address => readTokenMetadata({ client, token: address, blockNumber })),
  );
  return {
    blockNumber,
    ...snapshot.fees,
    deployedAccountCount: snapshot.deployedAccountCount,
    deployedSipaCount: snapshot.deployedSipaCount,
    frozenPortalCount: snapshot.frozenPortals.size,
    portalCount: portals.length,
    tokens: metadata.map(token => ({ ...token, ...tokenBalances(snapshot.holdings, token) })),
    labels: labelStats(manifest, snapshot, metadata),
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
  const [
    portalBalance,
    deployedSipaCount,
    deployedAccountCount,
    frozenPortals,
    reserves,
    subsidiesThatPayNothing,
    fpc,
    fees,
  ] = await Promise.all([
    readHoldings({
      client,
      holders: portals.map(portal => ({ holder: portal, token: portalToken(portalTokens, portal) })),
      blockNumber,
    }),
    readDeployedCount({ client, factories: distinctSIPAFactories(manifest), blockNumber }),
    readDeployedCount({ client, factories: distinctAddresses(manifest, 'accountFactory'), blockNumber }),
    readFrozenPortals(client, portals, blockNumber),
    readSubsidyReserves({ client, manifest, blockNumber }),
    readWithdrawalSubsidiesThatPayNothing({ client, manifest, blockNumber }),
    readFpcFunding({ client, funders: distinctAddresses(manifest, 'fpcFunder'), blockNumber }),
    readNetworkFees(client, blockNumber),
  ]);
  const holdings: HoldingsByField = { portalBalance, ...reserves, ...fpc };
  return { holdings, deployedSipaCount, deployedAccountCount, frozenPortals, subsidiesThatPayNothing, fees };
}

async function readNetworkFees(client: PublicClient, blockNumber: bigint) {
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

async function readFrozenPortals(client: PublicClient, portals: Address[], blockNumber: bigint): Promise<Set<Address>> {
  const statuses = await Promise.all(
    portals.map(portal =>
      client.readContract({ address: portal, abi: PORTAL_STATUS_ABI, functionName: '$frozen', blockNumber }),
    ),
  );
  return new Set(portals.filter((_, index) => statuses[index]));
}

async function readSubsidyReserves(args: { client: PublicClient; manifest: DeploymentManifest; blockNumber: bigint }) {
  const [depositSubsidyBalance, withdrawalSubsidyBalance, stablecoinWithdrawalSubsidyBalance, proverSubsidyBalance] =
    await Promise.all([
      readContractHoldings({ ...args, holders: distinctAddresses(args.manifest, 'depositSubsidy') }),
      readContractHoldings({ ...args, holders: distinctAddresses(args.manifest, 'withdrawalSubsidy') }),
      readContractHoldings({ ...args, holders: distinctAddresses(args.manifest, 'stablecoinWithdrawalSubsidy') }),
      readContractHoldings({ ...args, holders: distinctAddresses(args.manifest, 'proverSubsidy') }),
    ]);
  return { depositSubsidyBalance, withdrawalSubsidyBalance, stablecoinWithdrawalSubsidyBalance, proverSubsidyBalance };
}

async function readWithdrawalSubsidiesThatPayNothing(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  blockNumber: bigint;
}): Promise<Set<Address>> {
  const { client, manifest, blockNumber } = args;
  const plain = distinctAddresses(manifest, 'withdrawalSubsidy');
  const stablecoin = distinctAddresses(manifest, 'stablecoinWithdrawalSubsidy');
  const caps = await Promise.all([
    ...plain.map(subsidy =>
      Promise.all(
        PLAIN_WITHDRAWAL_FLOWS.map(async flow => {
          const [, maxSubsidy] = await client.readContract({
            address: subsidy,
            abi: PlainWithdrawalSubsidyAbi,
            functionName: '$flowPricing',
            args: [flow],
            blockNumber,
          });
          return maxSubsidy;
        }),
      ),
    ),
    ...stablecoin.map(async subsidy => {
      const [, maxSubsidy] = await client.readContract({
        address: subsidy,
        abi: StablecoinWithdrawalSubsidyAbi,
        functionName: '$pricing',
        blockNumber,
      });
      return [maxSubsidy];
    }),
  ]);
  return new Set([...plain, ...stablecoin].filter((_, index) => caps[index].every(cap => cap === 0n)));
}

async function readContractHoldings(args: {
  client: PublicClient;
  holders: Address[];
  blockNumber: bigint;
}): Promise<Holdings> {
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
  return readHoldings({
    ...args,
    holders: args.holders.map((holder, index) => ({ holder, token: getAddress(tokens[index]) })),
  });
}

async function readHoldings(args: {
  client: PublicClient;
  holders: Array<{ holder: Address; token: Address }>;
  blockNumber: bigint;
}): Promise<Holdings> {
  const balances = await Promise.all(
    args.holders.map(source =>
      args.client.readContract({
        address: source.token,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [source.holder],
        blockNumber: args.blockNumber,
      }),
    ),
  );
  return new Map(
    args.holders.map((source, index) => [source.holder, { token: source.token, amount: balances[index] }]),
  );
}

async function readFpcFunding(args: { client: PublicClient; funders: Address[]; blockNumber: bigint }) {
  const tokens = await Promise.all(
    args.funders.map(funder =>
      args.client.readContract({
        address: funder,
        abi: FPC_FUNDER_ABI,
        functionName: 'inputToken',
        blockNumber: args.blockNumber,
      }),
    ),
  );
  const holders = args.funders.map((holder, index) => ({ holder, token: getAddress(tokens[index]) }));
  const [fpcFunderBalance, bounties] = await Promise.all([
    readHoldings({ ...args, holders }),
    Promise.all(args.funders.map(funder => readFpcBounty(args.client, funder, args.blockNumber))),
  ]);
  const fpcFunderBounty = new Map(
    holders.map((source, index) => [source.holder, { token: source.token, amount: bounties[index] }]),
  );
  return { fpcFunderBalance, fpcFunderBounty };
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

function heldTokens(holdings: HoldingsByField): Set<Address> {
  return new Set(BALANCE_FIELDS.flatMap(field => [...holdings[field].values()].map(held => held.token)));
}

function labelStats(
  manifest: DeploymentManifest,
  snapshot: { holdings: HoldingsByField; frozenPortals: Set<Address>; subsidiesThatPayNothing: Set<Address> },
  metadata: TokenMetadata[],
): L1LabelTokenStats[] {
  const labels = [...new Set(manifest.deployments.map(deployment => deployment.label))];
  return labels.flatMap(label => {
    const deployments = manifest.deployments.filter(deployment => deployment.label === label);
    const own = labelHoldings(snapshot.holdings, deployments, snapshot.subsidiesThatPayNothing);
    const frozen = deployments.every(deployment => snapshot.frozenPortals.has(deployment.portal));
    const tokens = heldTokens(own);
    return metadata
      .filter(token => tokens.has(token.address))
      .map(token => ({ label, ...token, ...tokenBalances(own, token) }))
      .map(token => (frozen ? { ...token, depositSubsidyBalance: undefined } : token));
  });
}

function labelHoldings(
  holdings: HoldingsByField,
  deployments: Deployment[],
  payNothing: Set<Address>,
): HoldingsByField {
  const select = (field: BalanceField): Holdings =>
    new Map(
      deployments.flatMap(deployment => {
        const holder = deployment[BALANCE_HOLDERS[field]];
        if (holder === undefined || payNothing.has(holder)) {
          return [];
        }
        const held = holdings[field].get(holder);
        return held === undefined ? [] : [[holder, held] as const];
      }),
    );
  return Object.fromEntries(BALANCE_FIELDS.map(field => [field, select(field)])) as HoldingsByField;
}

function tokenBalances(holdings: HoldingsByField, token: TokenMetadata): L1TokenBalances {
  return Object.fromEntries(BALANCE_FIELDS.map(field => [field, tokenAmount(holdings[field], token)]));
}

function tokenAmount(holdings: Holdings, token: TokenMetadata): bigint | undefined {
  const amounts = [...holdings.values()].filter(held => held.token === token.address).map(held => held.amount);
  return amounts.length === 0
    ? undefined
    : excludeTokenDust(
        amounts.reduce((total, amount) => total + amount, 0n),
        token.decimals,
      );
}

async function readTokenMetadata(args: {
  client: PublicClient;
  token: Address;
  blockNumber: bigint;
}): Promise<TokenMetadata> {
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

export async function readTokenSymbol(args: {
  client: PublicClient;
  token: Address;
  blockNumber: bigint;
}): Promise<string> {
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
