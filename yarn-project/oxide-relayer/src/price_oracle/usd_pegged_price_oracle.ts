import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { ETH_USD_FEED_DECIMALS, priceFeedForChainId, readUsdPerEth } from '@oxide/oxide-client/eth_usd_price_feed.js';

import {
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  type PublicClient,
  erc20Abi,
  erc4626Abi,
} from 'viem';

import { type ExtensiblePriceOracle, type TokenPrice, USD_DECIMALS, tokenToUsd } from './price_oracle.js';

/** How the oracle values a token, decided once, when the oracle is created. */
type Route =
  | { kind: 'usd-token'; decimals: number }
  /** A token that a USD price contract, such as a `GoldUsdPrice`, values with `usdPerToken()`. */
  | { kind: 'usd-price'; price: EthAddress; decimals: number }
  | {
      kind: 'usd-vault-share';
      /** Decimals of the vault share, which set the share that `convertToAssets` is asked about. */
      decimals: number;
      assetDecimals: number;
    };

export interface UsdPeggedPriceOracleOptions {
  /** The L1 chain to price on. It selects the ETH/USD feed. */
  chainId: bigint;
  /** The tokens the oracle prices from the start. Each is classified when the oracle is created. */
  tokens: readonly EthAddress[];
  /** The USD price contract of each token that is not worth one USD, such as tokenized gold. */
  usdPrices?: readonly TokenUsdPrice[];
}

/** A token and the contract that prices it: `TOKEN()` names the token, `usdPerToken()` its USD price. */
export interface TokenUsdPrice {
  token: EthAddress;
  price: EthAddress;
}

const USD_PRICE_ABI = [
  {
    type: 'function',
    name: 'TOKEN',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'address' }],
  },
  {
    type: 'function',
    name: 'usdPerToken',
    stateMutability: 'view',
    inputs: [],
    outputs: [
      { name: 'usd', type: 'uint256' },
      { name: 'updatedAt', type: 'uint256' },
    ],
  },
] as const;

const ONE_USD = 10n ** BigInt(USD_DECIMALS);

/**
 * Prices gas with the chain's Chainlink ETH/USD feed, and each token without a market price:
 * - a USD token, for example DAI, at one USD per whole token;
 * - an ERC-4626 vault share whose asset is a USD token, for example sUSDS over USDS, at the assets that the vault
 *   converts it to, each whole asset at one USD. The vault rate is read on every price, so yield shows at once.
 *
 * - a token with a configured USD price contract, for example XAUt with its `GoldUsdPrice`, at the price that the
 *   contract reads from its feed. The contract refuses a stale answer, so the oracle does too.
 *
 * A token that answers `asset()` is a vault share; a token whose `asset()` reverts is a USD token. The oracle trusts
 * that each token without a price contract, or the asset of each vault share, is worth one USD. Only add a token that
 * is known to be one.
 *
 * TODO(leila): the price feed follow-up replaces it with an oracle that prices each token with a feed.
 */
export class UsdPeggedPriceOracle implements ExtensiblePriceOracle {
  private constructor(
    private readonly client: Pick<PublicClient, 'readContract' | 'getBlock'>,
    private readonly ethUsdFeed: EthAddress,
    /** Lower-case token address to its route. `addToken` adds to it. */
    private readonly routes: Map<string, Route>,
    /** Lower-case token address to its USD price contract. */
    private readonly usdPrices: ReadonlyMap<string, EthAddress>,
  ) {}

  /** Create the oracle and classify every token in `options.tokens`. Throws when one cannot be classified. */
  static async create(
    client: Pick<PublicClient, 'readContract' | 'getBlock'>,
    options: UsdPeggedPriceOracleOptions,
  ): Promise<UsdPeggedPriceOracle> {
    const usdPrices = new Map<string, EthAddress>();
    for (const { token, price } of options.usdPrices ?? []) {
      if (usdPrices.has(key(token))) {
        throw new Error(`token ${token} has two USD price contracts`);
      }
      usdPrices.set(key(token), price);
    }
    const routes = await Promise.all(
      options.tokens.map(async token => [key(token), await classify(client, token, usdPrices)] as const),
    );
    return new UsdPeggedPriceOracle(client, priceFeedForChainId(options.chainId), new Map(routes), usdPrices);
  }

  async addToken(token: EthAddress): Promise<void> {
    if (this.routes.has(key(token))) {
      return;
    }
    this.routes.set(key(token), await classify(this.client, token, this.usdPrices));
  }

  /** USD per ETH, scaled to 18 decimals. */
  async getEthPrice(): Promise<bigint> {
    const answer = await readUsdPerEth(this.client, this.ethUsdFeed);
    return answer * 10n ** (BigInt(USD_DECIMALS) - ETH_USD_FEED_DECIMALS);
  }

  async getTokenPrice(token: EthAddress): Promise<TokenPrice> {
    const route = this.routes.get(key(token));
    if (!route) {
      throw new Error(`token ${token} has no price: add it to the oracle first`);
    }
    if (route.kind === 'usd-token') {
      return { usdPerToken: ONE_USD, decimals: route.decimals };
    }
    if (route.kind === 'usd-price') {
      const [usdPerToken] = await this.client.readContract({
        address: route.price.toString(),
        abi: USD_PRICE_ABI,
        functionName: 'usdPerToken',
      });
      return { usdPerToken, decimals: route.decimals };
    }
    const assetsPerShare = await this.client.readContract({
      address: token.toString(),
      abi: erc4626Abi,
      functionName: 'convertToAssets',
      args: [10n ** BigInt(route.decimals)],
    });
    const usdPerToken = tokenToUsd(assetsPerShare, { usdPerToken: ONE_USD, decimals: route.assetDecimals });
    return { usdPerToken, decimals: route.decimals };
  }

  /** One line for each priced token, for a startup log. */
  describe(): string[] {
    return [...this.routes].map(([token, route]) => {
      switch (route.kind) {
        case 'usd-token':
          return `${token} priced as a USD token at one USD`;
        case 'usd-price':
          return `${token} priced by its USD price contract ${route.price.toString()}`;
        case 'usd-vault-share':
          return `${token} priced as an ERC-4626 share of a USD token, at the vault rate`;
      }
    });
  }
}

async function classify(
  client: Pick<PublicClient, 'readContract'>,
  token: EthAddress,
  usdPrices: ReadonlyMap<string, EthAddress>,
): Promise<Route> {
  const price = usdPrices.get(key(token));
  if (price) {
    const [priced, decimals] = await Promise.all([
      client.readContract({ address: price.toString(), abi: USD_PRICE_ABI, functionName: 'TOKEN' }),
      readDecimals(client, token),
    ]);
    if (!EthAddress.fromString(priced).equals(token)) {
      throw new Error(`USD price contract ${price} prices ${priced}, not token ${token}`);
    }
    return { kind: 'usd-price', price, decimals };
  }
  const asset = await readVaultAsset(client, token);
  if (asset === undefined) {
    return { kind: 'usd-token', decimals: await readDecimals(client, token) };
  }
  if (asset.equals(token)) {
    throw new Error(`cannot price token ${token}: it names itself as its ERC-4626 asset`);
  }
  const [decimals, assetDecimals] = await Promise.all([readDecimals(client, token), readDecimals(client, asset)]);
  return { kind: 'usd-vault-share', decimals, assetDecimals };
}

function readDecimals(client: Pick<PublicClient, 'readContract'>, token: EthAddress): Promise<number> {
  return client.readContract({ address: token.toString(), abi: erc20Abi, functionName: 'decimals' });
}

/**
 * The asset of `token` if it is an ERC-4626 vault, or undefined if `asset()` reverts. Any other error, for example an
 * RPC failure, throws, so a failed read never decides how a token is priced.
 */
async function readVaultAsset(
  client: Pick<PublicClient, 'readContract'>,
  token: EthAddress,
): Promise<EthAddress | undefined> {
  try {
    const asset = await client.readContract({ address: token.toString(), abi: erc4626Abi, functionName: 'asset' });
    return EthAddress.fromString(asset);
  } catch (error) {
    const reverted =
      error instanceof BaseError &&
      error.walk(
        cause => cause instanceof ContractFunctionRevertedError || cause instanceof ContractFunctionZeroDataError,
      );
    if (reverted) {
      return undefined;
    }
    throw error;
  }
}

function key(token: EthAddress): string {
  return token.toString().toLowerCase();
}
