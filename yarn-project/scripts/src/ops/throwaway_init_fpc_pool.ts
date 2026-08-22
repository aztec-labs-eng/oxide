import { createEthereumChain } from '@aztec/ethereum/chain';

import { deployerAccount, deployerAddress } from '@oxide/deploy-lib/deployer_account.js';
import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { IFPCFunderAbi, TestERC20Abi } from '@oxide/l1-contracts';

import {
  type Address,
  type LocalAccount,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodePacked,
  formatUnits,
  getAddress,
  http,
  parseAbi,
  parseUnits,
  zeroAddress,
} from 'viem';

/**
 * Throwaway (one run per environment, delete after the estate's envs all have their pool): initializes the
 * Uniswap v4 pool `FPCFunderTestnet` swaps through and seeds it with liquidity, signing everything with the
 * env's KMS deployer — it mints the env token to itself, so the only input to acquire is the fee asset.
 */

const POOL_FEE = 2500;
const POOL_TICK_SPACING = 25;
/** tick 887272 (v4's MAX_TICK) floored to the pool's spacing, so the position is full-range. */
const FULL_RANGE_TICK = 887250;
const SQRT_PRICE_1_1 = 79228162514264337593543950336n;
const POOL_ALREADY_INITIALIZED = '0x7983c051';

const PERMIT2 = getAddress('0x000000000022D473030F116dDEE9F6B43aC78BA3');
const SEPOLIA_POOL_MANAGER = getAddress('0xE03A1074c86CFeDd5C142C4F04F1a1536e203543');
const SEPOLIA_POSITION_MANAGER = getAddress('0x429ba70129df741B2Ca2a85BC3A2a3328e5c09b4');
const SEPOLIA_CHAIN_ID = 11155111;

const POOL_MANAGER_ABI = parseAbi([
  'function initialize((address,address,uint24,int24,address) key, uint160 sqrtPriceX96) returns (int24)',
]);
const POSITION_MANAGER_ABI = parseAbi(['function modifyLiquidities(bytes unlockData, uint256 deadline) payable']);
const PERMIT2_ABI = parseAbi([
  'function approve(address token, address spender, uint160 amount, uint48 expiration)',
  'function allowance(address user, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)',
]);

async function main() {
  const env = parseEnvFlag(process.argv);
  const version = parseStringFlag(process.argv, 'version') ?? 'v1';
  const plan = process.argv.includes('--plan');
  const wholeTokens = BigInt(parseStringFlag(process.argv, 'tokens') ?? '500');

  const state = VersionState.forEnv(env, version);
  const [token, funder, chainId, l1RpcUrl, deployer] = await Promise.all([
    state.token(),
    state.getFpcFunder(),
    state.chainId(),
    state.l1RpcUrl(),
    deployerAddress(state),
  ]);

  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl) });

  // The funder is the authority on the fee asset once portal-contracts has run; before that the caller supplies it.
  const feeAssetFlag = parseStringFlag(process.argv, 'fee-asset');
  const feeAsset = funder
    ? await publicClient.readContract({ address: funder as Address, abi: IFPCFunderAbi, functionName: 'FEE_ASSET' })
    : feeAssetFlag;
  if (!feeAsset) {
    throw new Error(`no FPCFunder recorded for '${version}' — pass --fee-asset 0x… (the rollup's L1 fee asset).`);
  }

  const poolManager =
    (parseStringFlag(process.argv, 'pool-manager') as Address | undefined) ??
    (Number(chainId) === SEPOLIA_CHAIN_ID ? SEPOLIA_POOL_MANAGER : undefined);
  const positionManager =
    (parseStringFlag(process.argv, 'position-manager') as Address | undefined) ??
    (Number(chainId) === SEPOLIA_CHAIN_ID ? SEPOLIA_POSITION_MANAGER : undefined);
  if (!poolManager || !positionManager) {
    throw new Error(`chain ${chainId} has no built-in v4 addresses — pass --pool-manager and --position-manager.`);
  }

  const [tokenAddr, feeAddr] = [getAddress(token), getAddress(feeAsset)];
  const [currency0, currency1]: [Address, Address] =
    tokenAddr.toLowerCase() < feeAddr.toLowerCase() ? [tokenAddr, feeAddr] : [feeAddr, tokenAddr];
  const poolKey = [currency0, currency1, POOL_FEE, POOL_TICK_SPACING, zeroAddress] as const;

  const decimals = await Promise.all(
    [tokenAddr, feeAddr].map(a =>
      publicClient.readContract({ address: a, abi: TestERC20Abi, functionName: 'decimals' }),
    ),
  );
  if (decimals[0] !== decimals[1]) {
    throw new Error(`decimals differ (token ${decimals[0]}, fee asset ${decimals[1]}) — the 1:1 price would be wrong.`);
  }
  const amount = parseUnits(wholeTokens.toString(), decimals[0]);

  const needsInit = await poolNeedsInit(publicClient, poolManager, poolKey, deployer as Address);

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

  console.error(`pool: env=${env} token=${tokenAddr} feeAsset=${feeAddr} fee=${POOL_FEE} spacing=${POOL_TICK_SPACING}`);
  console.error(
    `deployer ${deployer}: ${formatUnits(tokenBalance, decimals[0])} token, ${formatUnits(feeBalance, decimals[1])} fee asset, ${formatUnits(ethBalance, 18)} ETH`,
  );
  console.error(needsInit ? 'pool is not initialized — this run initializes it.' : 'pool is already initialized.');

  if (feeBalance < amount) {
    const line = `deployer holds ${formatUnits(feeBalance, decimals[1])} of ${formatUnits(amount, decimals[1])} fee asset — send the shortfall to ${deployer} (the faucet is the source, same as l2-contracts's bridge).`;
    if (!plan) {
      throw new Error(line);
    }
    console.error(`--plan: ${line}`);
  }
  if (plan) {
    console.log(
      `--plan: would ${mintShort > 0n ? `mint ${formatUnits(mintShort, decimals[0])} token, ` : ''}${needsInit ? 'initialize the pool at 1:1, ' : ''}approve Permit2, and mint a full-range position of ${wholeTokens} per side.`,
    );
    return;
  }

  const account: LocalAccount = await deployerAccount(state);
  const wallet = createWalletClient({ account, chain, transport: http(l1RpcUrl) });
  interface SendCall {
    address: Address;
    abi: readonly unknown[];
    functionName: string;
    args: readonly unknown[];
  }
  const send = async (call: SendCall, label: string) => {
    const gas = await publicClient.estimateContractGas({ ...call, account } as never);
    const hash = await wallet.writeContract({ ...call, gas: (gas * 3n) / 2n } as never);
    await publicClient.waitForTransactionReceipt({ hash });
    console.error(`${label}: ${hash}`);
  };

  if (mintShort > 0n) {
    await send(
      { address: tokenAddr, abi: TestERC20Abi, functionName: 'mint', args: [deployer as Address, mintShort] },
      `mint ${formatUnits(mintShort, decimals[0])} token to the deployer`,
    );
  }

  if (needsInit) {
    await send(
      { address: poolManager, abi: POOL_MANAGER_ABI, functionName: 'initialize', args: [poolKey, SQRT_PRICE_1_1] },
      'initialize pool at 1:1',
    );
  }

  for (const currency of [currency0, currency1]) {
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

  // At a 1:1 price a full-range position of liquidity L settles ~L of each side; the 1% headroom covers rounding.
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
  const settleParams = encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [currency0, currency1]);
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
    `mint full-range position (${wholeTokens} per side)`,
  );

  if (await poolNeedsInit(publicClient, poolManager, poolKey, deployer as Address)) {
    throw new Error('the pool still reports uninitialized after this run — inspect the transactions above.');
  }
  console.error(`Done. Verify the funder's route with: oxide env fund-fpc --env ${env} --version ${version} --plan`);
}

/** True when `initialize` would succeed; a PoolAlreadyInitialized revert means the pool exists. */
async function poolNeedsInit(
  publicClient: ReturnType<typeof createPublicClient>,
  poolManager: Address,
  poolKey: readonly [Address, Address, number, number, Address],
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

/** The message plus every cause's raw revert data, so an unknown custom-error selector is findable. */
function errorText(err: unknown): string {
  const parts: string[] = [];
  let e = err as { message?: string; raw?: string; data?: unknown; cause?: unknown } | undefined;
  while (e) {
    for (const v of [e.message, e.raw, e.data]) {
      if (typeof v === 'string') {
        parts.push(v);
      }
    }
    e = e.cause as typeof e;
  }
  return parts.join(' ');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
