import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Address } from 'viem';
import { z } from 'zod';

import { REPO_ROOT } from './repo_root.js';
import type { DesiredEnvironment } from './spec.js';

const AddressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/)
  .transform(value => value.toLowerCase() as Address);

/** The DeFi contracts that Oxide uses on one L1 network, as `l1-contracts/defi/<network>.json` gives them. */
export const DefiNetworkSchema = z.strictObject({
  curve: z.strictObject({ threePool: AddressSchema, threePoolToken: AddressSchema }),
  ethUsdFeed: AddressSchema,
  tokens: z.strictObject({ dai: AddressSchema, usdc: AddressSchema, usdt: AddressSchema, weth: AddressSchema }),
  uniswap: z.strictObject({
    permit2: AddressSchema,
    universalRouter: AddressSchema,
    v2: z.strictObject({ daiWethPair: AddressSchema }),
    v3: z.strictObject({
      factory: AddressSchema,
      positionManager: AddressSchema,
      swapRouter02: AddressSchema,
      usdcWethPool: AddressSchema,
      usdcWethPoolFee: z.number().int().nonnegative(),
    }),
    v4: z.strictObject({
      ethFeeAssetPool: z.strictObject({
        fee: z.number().int().nonnegative(),
        feeAsset: AddressSchema,
        hooks: AddressSchema,
        tickSpacing: z.number().int().positive(),
      }),
      poolManager: AddressSchema,
      positionManager: AddressSchema,
      stateView: AddressSchema,
    }),
  }),
});

export type DefiNetwork = z.infer<typeof DefiNetworkSchema>;

/** Read and check `l1-contracts/defi/<network>.json`. */
export function readDefiNetwork(network: string, root: string = REPO_ROOT): DefiNetwork {
  const file = path.join(root, 'l1-contracts', 'defi', `${network}.json`);
  return DefiNetworkSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
}

/** The DeFi network of a deployment env, or `undefined` for an env that has no DeFi contracts. */
export function defiNetworkOf(spec: DesiredEnvironment): DefiNetwork | undefined {
  return spec.l1.defiNetwork ? readDefiNetwork(spec.l1.defiNetwork) : undefined;
}

/**
 * The L1 tokens that fund the env's SIPAs: the portal token, and USDC and USDT when the env has a DeFi network,
 * because its SIPAs swap them into the portal token through the 3pool.
 */
export function depositTokensOf(spec: DesiredEnvironment): string[] {
  const defi = defiNetworkOf(spec);
  return [spec.l1.token.address, ...(defi ? [defi.tokens.usdc, defi.tokens.usdt] : [])];
}

/** The route that `FPCFunderDAI` swaps the portal token along, as its constructor takes it. */
export function fpcFunderRoute(defi: DefiNetwork) {
  return {
    threePool: defi.curve.threePool,
    universalRouter: defi.uniswap.universalRouter,
    weth: defi.tokens.weth,
    usdcWethPoolFee: defi.uniswap.v3.usdcWethPoolFee,
    feeAssetEthPoolFee: defi.uniswap.v4.ethFeeAssetPool.fee,
    feeAssetEthPoolTickSpacing: defi.uniswap.v4.ethFeeAssetPool.tickSpacing,
    feeAssetEthPoolHooks: defi.uniswap.v4.ethFeeAssetPool.hooks,
  };
}

/**
 * Throw unless the env's L1 inputs are the network's: the portal token must be the 3pool's DAI, the price feed must
 * be the network's ETH/USD feed and the rollup fee asset must be the one that the network's v4 pool pairs with ETH.
 */
export function assertEnvMatchesDefiNetwork(
  defi: DefiNetwork,
  inputs: { network: string; token: string; priceFeed: string; feeAsset: string },
): void {
  const checks: Array<[string, string, string]> = [
    ['tokens.dai', defi.tokens.dai, inputs.token],
    ['ethUsdFeed', defi.ethUsdFeed, inputs.priceFeed],
    ['uniswap.v4.ethFeeAssetPool.feeAsset', defi.uniswap.v4.ethFeeAssetPool.feeAsset, inputs.feeAsset],
  ];
  for (const [field, expected, actual] of checks) {
    if (expected.toLowerCase() !== actual.toLowerCase()) {
      throw new Error(`DeFi network ${inputs.network}: ${field} is ${expected}, but the deployment env has ${actual}.`);
    }
  }
}
