import {
  type Address,
  encodeAbiParameters,
  getAddress,
  keccak256,
  zeroAddress,
} from 'viem';

export const POOL_FEE = 2500;
export const POOL_TICK_SPACING = 25;
/** Tick 887272 (v4's MAX_TICK) floored to the pool's spacing, so the position is full-range. */
export const FULL_RANGE_TICK = 887250;
export const SQRT_PRICE_1_1 = 79228162514264337593543950336n;

export type UniswapPoolKey = readonly [Address, Address, number, number, Address];

/** The funder and the initializer must derive the exact same sorted Uniswap v4 PoolKey. */
export function uniswapPoolKey(token: string, feeAsset: string): UniswapPoolKey {
  const tokenAddress = getAddress(token);
  const feeAssetAddress = getAddress(feeAsset);
  const [currency0, currency1]: [Address, Address] =
    tokenAddress.toLowerCase() < feeAssetAddress.toLowerCase()
      ? [tokenAddress, feeAssetAddress]
      : [feeAssetAddress, tokenAddress];
  return [currency0, currency1, POOL_FEE, POOL_TICK_SPACING, zeroAddress];
}

/** PoolIdLibrary.toId: keccak256(abi.encode(PoolKey)). */
export function uniswapPoolId(key: UniswapPoolKey): `0x${string}` {
  return keccak256(
    encodeAbiParameters(
      [
        {
          type: 'tuple',
          components: [
            { type: 'address' },
            { type: 'address' },
            { type: 'uint24' },
            { type: 'int24' },
            { type: 'address' },
          ],
        },
      ],
      [key],
    ),
  );
}

export type UniswapPoolAction = 'initialize-and-seed' | 'seed-liquidity' | 'none';

/** Initialization and active liquidity are separate on-chain facts; neither an SSM marker nor a version owns them. */
export function requiredUniswapPoolAction(needsInitialization: boolean, activeLiquidity: bigint): UniswapPoolAction {
  if (activeLiquidity > 0n) {
    return 'none';
  }
  return needsInitialization ? 'initialize-and-seed' : 'seed-liquidity';
}

export function parseLiquidityTokens(raw: string | undefined): bigint {
  if (raw === undefined) {
    return 500n;
  }
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new Error(`--tokens must be a positive whole-token amount (got '${raw}').`);
  }
  return BigInt(raw);
}
