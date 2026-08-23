import { createEthereumChain } from '@aztec/ethereum/chain';

import { approve } from '@oxide/deploy-lib/approval.js';
import { deployerAccount, deployerAddress } from '@oxide/deploy-lib/deployer_account.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { type Env, VersionState } from '@oxide/deploy-lib/state.js';
import { IFPCFunderAbi, TestERC20Abi } from '@oxide/l1-contracts';

import {
  type Address,
  type LocalAccount,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodePacked,
  formatEther,
  formatGwei,
  formatUnits,
  getAddress,
  http,
  parseAbi,
  parseUnits,
} from 'viem';

import {
  FULL_RANGE_TICK,
  SQRT_PRICE_1_1,
  requiredUniswapPoolAction,
  uniswapPoolId,
  uniswapPoolKey,
} from '../uniswap_pool_config.js';

const POOL_ALREADY_INITIALIZED = '0x7983c051';
const PERMIT2 = getAddress('0x000000000022D473030F116dDEE9F6B43aC78BA3');
const SEPOLIA_POOL_MANAGER = getAddress('0xE03A1074c86CFeDd5C142C4F04F1a1536e203543');
const SEPOLIA_POSITION_MANAGER = getAddress('0x429ba70129df741B2Ca2a85BC3A2a3328e5c09b4');
export const SEPOLIA_STATE_VIEW = getAddress('0xe1dd9c3fa50edb962e442f60dfbc432e24537e4c');
const SEPOLIA_CHAIN_ID = 11155111;

const POOL_MANAGER_ABI = parseAbi([
  'function initialize((address,address,uint24,int24,address) key, uint160 sqrtPriceX96) returns (int24)',
]);
const POSITION_MANAGER_ABI = parseAbi(['function modifyLiquidities(bytes unlockData, uint256 deadline) payable']);
const PERMIT2_ABI = parseAbi([
  'function approve(address token, address spender, uint160 amount, uint48 expiration)',
  'function allowance(address user, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)',
]);
export const STATE_VIEW_ABI = parseAbi(['function getLiquidity(bytes32 poolId) view returns (uint128 liquidity)']);

export interface UniswapPoolOpts {
  env: Env;
  version: string;
  /** Initial full-range liquidity in whole tokens per side. */
  tokens: bigint;
  plan?: boolean;
  yes?: boolean;
  poolManager?: string;
  positionManager?: string;
  stateView?: string;
}

/**
 * Converge the testnet FPC funder's shared Uniswap v4 route. Pool identity comes from the env token and the
 * version's rollup fee asset, not the FPCFunder address, so a version redeploy is an on-chain no-op while the
 * pair remains the same. A changed token or fee asset naturally selects a new pool.
 */
export async function ensureUniswapPool(opts: UniswapPoolOpts): Promise<void> {
  const { env, version } = opts;
  if (profileFor(env).l1Token !== 'deploy-test') {
    console.log(`uniswap-pool: '${env}' uses the production FPC route; no environment pool is required.`);
    return;
  }

  const state = VersionState.forEnv(env, version);
  const [token, funder, chainId, l1RpcUrl, deployer] = await Promise.all([
    state.token(),
    state.getFpcFunder(),
    state.chainId(),
    state.l1RpcUrl(),
    deployerAddress(state),
  ]);
  if (!funder) {
    throw new Error(`uniswap-pool: no FPCFunder recorded for '${version}' — run portal-contracts first.`);
  }

  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl) });
  const feeAsset = await publicClient.readContract({
    address: funder as Address,
    abi: IFPCFunderAbi,
    functionName: 'FEE_ASSET',
  });
  const poolManager = resolveAddress(opts.poolManager, chainId, SEPOLIA_POOL_MANAGER, 'pool-manager');
  const positionManager = resolveAddress(opts.positionManager, chainId, SEPOLIA_POSITION_MANAGER, 'position-manager');
  const stateView = resolveAddress(opts.stateView, chainId, SEPOLIA_STATE_VIEW, 'state-view');
  const poolKey = uniswapPoolKey(token, feeAsset);
  const poolId = uniswapPoolId(poolKey);
  const needsInitialization = await poolNeedsInitialization(publicClient, poolManager, poolKey, deployer as Address);
  const activeLiquidity = needsInitialization
    ? 0n
    : await publicClient.readContract({ address: stateView, abi: STATE_VIEW_ABI, functionName: 'getLiquidity', args: [poolId] });
  const action = requiredUniswapPoolAction(needsInitialization, activeLiquidity);

  console.error(
    `uniswap-pool: env=${env} version=${version} poolId=${poolId}\n` +
      `  token=${getAddress(token)} feeAsset=${getAddress(feeAsset)} activeLiquidity=${activeLiquidity}`,
  );
  if (action === 'none') {
    console.log('Uniswap v4 pool already has active liquidity; no approvals, transactions, tokens or ETH spent.');
    return;
  }

  const [tokenAddr, feeAddr] = [getAddress(token), getAddress(feeAsset)];
  const decimals = await Promise.all(
    [tokenAddr, feeAddr].map(address =>
      publicClient.readContract({ address, abi: TestERC20Abi, functionName: 'decimals' }),
    ),
  );
  if (decimals[0] !== decimals[1]) {
    throw new Error(`decimals differ (token ${decimals[0]}, fee asset ${decimals[1]}) — the 1:1 price would be wrong.`);
  }
  const amount = parseUnits(opts.tokens.toString(), decimals[0]);
  const [tokenBalance, feeBalance, ethBalance] = await Promise.all([
    publicClient.readContract({
      address: tokenAddr,
      abi: TestERC20Abi,
      functionName: 'balanceOf',
      args: [deployer as Address],
    }),
    publicClient.readContract({
      address: feeAddr,
      abi: TestERC20Abi,
      functionName: 'balanceOf',
      args: [deployer as Address],
    }),
    publicClient.getBalance({ address: deployer as Address }),
  ]);
  const mintShort = tokenBalance < amount ? amount - tokenBalance : 0n;
  const feeShort = feeBalance < amount ? amount - feeBalance : 0n;

  console.error(
    `  deployer=${deployer}: ${formatUnits(tokenBalance, decimals[0])} token, ` +
      `${formatUnits(feeBalance, decimals[1])} fee asset, ${formatEther(ethBalance)} ETH`,
  );
  console.error(
    `  action=${action}; target=${opts.tokens} whole tokens per side. The fee asset is committed to a ` +
      'full-range position NFT owned by the deployer; ETH pays gas only and no call sends ETH value.',
  );

  if (feeShort > 0n) {
    const line =
      `deployer needs ${formatUnits(feeShort, decimals[1])} more fee asset (${feeAddr}); send it to ${deployer} ` +
      'before resuming this graph node.';
    if (!opts.plan) {
      throw new Error(line);
    }
    console.error(`--plan: ${line}`);
  }
  if (opts.plan) {
    console.log(
      `--plan: would ${mintShort > 0n ? `mint ${formatUnits(mintShort, decimals[0])} test tokens, ` : ''}` +
        `${needsInitialization ? 'initialize the pool at 1:1, ' : ''}set any missing approvals and mint one ` +
        `full-range ${opts.tokens}-per-side position. A fresh account uses up to 7 gas-paying transactions.`,
    );
    return;
  }

  await approve(env, {
    yes: opts.yes,
    question:
      `${action === 'initialize-and-seed' ? 'Initialize and seed' : 'Seed'} Uniswap pool ${poolId}, ` +
      `committing ${opts.tokens} fee-asset tokens plus gas from ${deployer}?`,
    phrase: env,
  });

  const account: LocalAccount = await deployerAccount(state);
  const wallet = createWalletClient({ account, chain, transport: http(l1RpcUrl) });
  let totalGasCost = 0n;
  interface SendCall {
    address: Address;
    abi: readonly unknown[];
    functionName: string;
    args: readonly unknown[];
  }
  const send = async (call: SendCall, label: string) => {
    const [gas, gasPrice] = await Promise.all([
      publicClient.estimateContractGas({ ...call, account } as never),
      publicClient.getGasPrice(),
    ]);
    console.error(
      `${label}: estimated ${gas} gas at ${formatGwei(gasPrice)} gwei (~${formatEther(gas * gasPrice)} ETH)`,
    );
    const hash = await wallet.writeContract({ ...call, gas: (gas * 3n) / 2n } as never);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    totalGasCost += receipt.gasUsed * receipt.effectiveGasPrice;
    console.error(`${label}: ${hash}`);
  };

  if (mintShort > 0n) {
    await send(
      { address: tokenAddr, abi: TestERC20Abi, functionName: 'mint', args: [deployer as Address, mintShort] },
      `mint ${formatUnits(mintShort, decimals[0])} test tokens to the deployer`,
    );
  }

  if (needsInitialization) {
    await send(
      { address: poolManager, abi: POOL_MANAGER_ABI, functionName: 'initialize', args: [poolKey, SQRT_PRICE_1_1] },
      'initialize pool at 1:1',
    );
  }

  for (const currency of poolKey.slice(0, 2) as Address[]) {
    const allowance = await publicClient.readContract({
      address: currency,
      abi: TestERC20Abi,
      functionName: 'allowance',
      args: [deployer as Address, PERMIT2],
    });
    if (allowance < amount) {
      await send(
        { address: currency, abi: TestERC20Abi, functionName: 'approve', args: [PERMIT2, 2n ** 256n - 1n] },
        `approve Permit2 for ${currency}`,
      );
    }
    const [permitAmount, expiration] = await publicClient.readContract({
      address: PERMIT2,
      abi: PERMIT2_ABI,
      functionName: 'allowance',
      args: [deployer as Address, currency, positionManager],
    });
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (permitAmount < amount || expiration <= nowSeconds) {
      await send(
        {
          address: PERMIT2,
          abi: PERMIT2_ABI,
          functionName: 'approve',
          args: [currency, positionManager, amount, nowSeconds + 3600],
        },
        `Permit2.approve position manager for ${currency}`,
      );
    }
  }

  // At a 1:1 price a full-range position of liquidity L settles approximately L of each side; the 1% headroom
  // covers rounding. No native currency is in this pool, so modifyLiquidities receives no ETH value.
  const amountMax = amount + amount / 100n;
  const actions = encodePacked(['uint8', 'uint8'], [0x02, 0x0d]); // MINT_POSITION, SETTLE_PAIR
  const mintParams = encodeAbiParameters(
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
      { type: 'int24' },
      { type: 'int24' },
      { type: 'uint256' },
      { type: 'uint128' },
      { type: 'uint128' },
      { type: 'address' },
      { type: 'bytes' },
    ],
    [poolKey, -FULL_RANGE_TICK, FULL_RANGE_TICK, amount, amountMax, amountMax, deployer as Address, '0x'],
  );
  const settleParams = encodeAbiParameters(
    [{ type: 'address' }, { type: 'address' }],
    [poolKey[0], poolKey[1]],
  );
  const unlockData = encodeAbiParameters(
    [{ type: 'bytes' }, { type: 'bytes[]' }],
    [actions, [mintParams, settleParams]],
  );
  await send(
    {
      address: positionManager,
      abi: POSITION_MANAGER_ABI,
      functionName: 'modifyLiquidities',
      args: [unlockData, BigInt(Math.floor(Date.now() / 1000) + 600)],
    },
    `mint full-range position (${opts.tokens} tokens per side)`,
  );

  const liquidity = await publicClient.readContract({
    address: stateView,
    abi: STATE_VIEW_ABI,
    functionName: 'getLiquidity',
    args: [poolId],
  });
  if (liquidity === 0n) {
    throw new Error('Uniswap pool still has zero active liquidity after this run; inspect the transactions above.');
  }
  console.error(
    `Uniswap pool ready: activeLiquidity=${liquidity}; actual transaction gas cost=${formatEther(totalGasCost)} ETH.`,
  );
}

function resolveAddress(
  supplied: string | undefined,
  chainId: string,
  sepoliaDefault: Address,
  flag: string,
): Address {
  if (supplied) {
    return getAddress(supplied);
  }
  if (Number(chainId) === SEPOLIA_CHAIN_ID) {
    return sepoliaDefault;
  }
  throw new Error(`chain ${chainId} has no built-in --${flag}; pass --${flag} 0x… explicitly.`);
}

/** True when initialize would succeed; PoolAlreadyInitialized proves the key already exists. */
async function poolNeedsInitialization(
  publicClient: ReturnType<typeof createPublicClient>,
  poolManager: Address,
  poolKey: ReturnType<typeof uniswapPoolKey>,
  account: Address,
): Promise<boolean> {
  try {
    await publicClient.simulateContract({
      address: poolManager,
      abi: POOL_MANAGER_ABI,
      functionName: 'initialize',
      args: [poolKey, SQRT_PRICE_1_1],
      account,
    });
    return true;
  } catch (err) {
    if (errorText(err).includes(POOL_ALREADY_INITIALIZED.slice(2))) {
      return false;
    }
    throw err;
  }
}

function errorText(err: unknown): string {
  const parts: string[] = [];
  let current = err as { message?: string; raw?: string; data?: unknown; cause?: unknown } | undefined;
  while (current) {
    for (const value of [current.message, current.raw, current.data]) {
      if (typeof value === 'string') {
        parts.push(value);
      }
    }
    current = current.cause as typeof current;
  }
  return parts.join(' ');
}
