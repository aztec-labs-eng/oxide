import { AiCallCuratorVaultAbi } from '@oxide/l1-contracts/abis/AiCallCuratorVault.js';
import { UniswapV3PoolAbi } from '@oxide/l1-contracts/abis/UniswapV3Pool.js';

import { type Address, type PublicClient, getAddress } from 'viem';

import { type CallProposal, PLACEHOLDERS } from './planner.js';
import { type AiCallSandboxDemo, type AiCallSandboxLive, SANDBOX_SYMBOLS } from './sandbox_registry.js';

const { spendable: SPENDABLE, recipient: RECIPIENT, executor: EXECUTOR, deadline: DEADLINE } = PLACEHOLDERS;
const tok = (symbol: string) => `${PLACEHOLDERS.tokenPrefix}${symbol}`;
const data = (name: string) => `${PLACEHOLDERS.dataPrefix}${name}`;

/** Chain state that a correct plan depends on, such as the current pool tick. The wallet reads it, not the model. */
export interface InteractionEnv {
  spendable: bigint;
  daiUsdcTick: number;
  /** Whether DAI is `token0` of the Uniswap v3 DAI/USDC pool. */
  daiIsToken0: boolean;
}

/** One scripted DeFi interaction of the sandbox demo. */
export interface SandboxInteraction {
  id: string;
  title: string;
  /** A request that a user could type. */
  request: string;
  /** The curated output token: the wallet's Receive choice. */
  output: string;
  /** `real` for released bytecode, `mock` for a faithful stand-in. */
  source: 'real' | 'mock';
  /** The verifier and executor extensions that the interaction needs. */
  extensions: string[];
  /** The proposal that a correct planner makes. */
  proposal: (env: InteractionEnv) => CallProposal;
}

const V3_SINGLE = 'exactInputSingle((address,address,uint24,address,uint256,uint256,uint256,uint160))';
const V3_MINT = 'mint((address,address,uint24,int24,int24,uint256,uint256,uint256,uint256,address,uint256))';
const BALANCER_SWAP = 'swap((bytes32,uint8,address,address,uint256,bytes),(address,bool,address,bool),uint256,uint256)';
const PENDLE_BUY_PT =
  'swapExactTokenForPt(address,address,uint256,(uint256,uint256,uint256,uint256,uint256),(address,uint256,address,address,(uint8,address,bytes,bool)),(address,uint256,((uint256,uint256,uint256,uint8,address,address,address,address,uint256,uint256,uint256,bytes),bytes,uint256)[],((uint256,uint256,uint256,uint8,address,address,address,address,uint256,uint256,uint256,bytes),bytes,uint256)[],bytes))';

const call = (protocol: string, functionSignature: string, args: unknown[], explanation: string): CallProposal => ({
  protocol,
  functionSignature,
  args,
  explanation,
});

/** A single-sided DAI range of the DAI/USDC pool: above the price when DAI is token0, below it otherwise. */
function daiOnlyRange(env: InteractionEnv): [number, number] {
  return env.daiIsToken0
    ? [env.daiUsdcTick + 10, env.daiUsdcTick + 1010]
    : [env.daiUsdcTick - 1010, env.daiUsdcTick - 10];
}

/** The 20 scripted interactions. Each one runs through the planner interface, the verifier and the executor. */
export const SANDBOX_INTERACTIONS: SandboxInteraction[] = [
  {
    id: 'v2-multihop',
    title: 'Uniswap V2 exact-in swap through WETH',
    request: 'withdraw 50 DAI and swap it to USDC through WETH on Uniswap V2',
    output: 'USDC',
    source: 'real',
    extensions: [],
    proposal: () =>
      call(
        'uniswap-v2',
        'swapExactTokensForTokens(uint256,uint256,address[],address,uint256)',
        [SPENDABLE, '0', [tok('DAI'), tok('WETH'), tok('USDC')], RECIPIENT, DEADLINE],
        'Swap DAI to USDC through WETH.',
      ),
  },
  {
    id: 'vault-deposit',
    title: 'ERC-4626 deposit into the Morpho DAI Prime vault',
    request: 'put 50 DAI in the Morpho DAI Prime vault',
    output: 'mDAI-prime',
    source: 'mock',
    extensions: [],
    proposal: () =>
      call('morpho-dai-prime', 'deposit(uint256,address)', [SPENDABLE, RECIPIENT], 'Deposit into the vault.'),
  },
  {
    id: 'sky-dai-to-usds',
    title: 'Sky DaiUsds.daiToUsds',
    request: 'withdraw 50 DAI and upgrade it to USDS',
    output: SANDBOX_SYMBOLS.usds,
    source: 'mock',
    extensions: [],
    proposal: () =>
      call('sky-dai-usds', 'daiToUsds(address,uint256)', [RECIPIENT, SPENDABLE], 'Convert DAI to USDS 1:1.'),
  },
  {
    id: 'aave-supply',
    title: 'Aave v3 Pool.supply',
    request: 'supply 50 DAI to Aave',
    output: SANDBOX_SYMBOLS.aToken,
    source: 'mock',
    extensions: [],
    proposal: () =>
      call(
        'aave-v3',
        'supply(address,uint256,address,uint16)',
        [tok('DAI'), SPENDABLE, RECIPIENT, '0'],
        'Supply DAI on behalf of the user.',
      ),
  },
  {
    id: 'v2-exact-out',
    title: 'Uniswap V2 exact-out swap',
    request: 'withdraw 50 DAI and buy exactly 45 USDC on Uniswap V2',
    output: 'USDC',
    source: 'real',
    extensions: [],
    proposal: () =>
      call(
        'uniswap-v2',
        'swapTokensForExactTokens(uint256,uint256,address[],address,uint256)',
        [(45n * 10n ** 18n).toString(), SPENDABLE, [tok('DAI'), tok('USDC')], RECIPIENT, DEADLINE],
        'Buy exactly 45 USDC with at most the spendable DAI.',
      ),
  },
  {
    id: 'curve-exchange',
    title: 'Curve stableswap-ng exchange',
    request: 'withdraw 50 DAI and swap it to USDC on Curve',
    output: 'USDC',
    source: 'mock',
    extensions: [],
    proposal: () =>
      call(
        'curve-dai-usdc',
        'exchange(int128,int128,uint256,uint256,address)',
        ['0', '1', SPENDABLE, '0', RECIPIENT],
        'Swap coin 0 (DAI) for coin 1 (USDC).',
      ),
  },
  {
    id: 'curve-add-liquidity',
    title: 'Curve stableswap-ng single-sided add_liquidity',
    request: 'add 50 DAI of liquidity to the Curve DAI/USDC pool',
    output: SANDBOX_SYMBOLS.curveLp,
    source: 'mock',
    extensions: [],
    proposal: () =>
      call(
        'curve-dai-usdc',
        'add_liquidity(uint256[],uint256,address)',
        [[SPENDABLE, '0'], '0', RECIPIENT],
        'Add DAI only.',
      ),
  },
  {
    id: 'sdai-referral',
    title: 'sDAI deposit with a referral code',
    request: 'deposit 50 DAI into sDAI with referral code 7',
    output: SANDBOX_SYMBOLS.sdai,
    source: 'mock',
    extensions: [],
    proposal: () =>
      call('sdai', 'deposit(uint256,address,uint16)', [SPENDABLE, RECIPIENT, '7'], 'Deposit with referral 7.'),
  },
  {
    id: 'psm-buy-gem',
    title: 'LitePSM buyGem (exact USDC out)',
    request: 'withdraw 50 DAI and buy exactly 45 USDC from the Maker PSM',
    output: 'USDC',
    source: 'mock',
    extensions: [],
    proposal: () =>
      call(
        'lite-psm',
        'buyGem(address,uint256)',
        [RECIPIENT, (45n * 10n ** 18n).toString()],
        'Buy 45 USDC. USDC has 18 decimals on this chain.',
      ),
  },
  {
    id: 'comet-supply',
    title: 'Compound v3 Comet.supplyTo',
    request: 'supply 50 DAI to Compound v3',
    output: SANDBOX_SYMBOLS.comet,
    source: 'mock',
    extensions: [],
    proposal: () =>
      call(
        'compound-v3',
        'supplyTo(address,address,uint256)',
        [RECIPIENT, tok('DAI'), SPENDABLE],
        'Supply DAI to the user.',
      ),
  },
  {
    id: 'v2-to-eth',
    title: 'Uniswap V2 swap to native ETH',
    request: 'withdraw 50 DAI and swap it to ETH',
    output: SANDBOX_SYMBOLS.eth,
    source: 'real',
    extensions: ['E3'],
    proposal: () =>
      call(
        'uniswap-v2',
        'swapExactTokensForETH(uint256,uint256,address[],address,uint256)',
        [SPENDABLE, '0', [tok('DAI'), tok('WETH')], RECIPIENT, DEADLINE],
        'Swap DAI to ETH.',
      ),
  },
  {
    id: 'v3-exact-input-single',
    title: 'Uniswap v3 exactInputSingle',
    request: 'withdraw 50 DAI and swap it to USDC on Uniswap v3',
    output: 'USDC',
    source: 'real',
    extensions: ['E1', 'E2'],
    proposal: () =>
      call(
        'uniswap-v3',
        V3_SINGLE,
        [
          {
            tokenIn: tok('DAI'),
            tokenOut: tok('USDC'),
            fee: '100',
            recipient: RECIPIENT,
            deadline: DEADLINE,
            amountIn: SPENDABLE,
            amountOutMinimum: '0',
            sqrtPriceLimitX96: '0',
          },
        ],
        'Swap in the 0.01% pool.',
      ),
  },
  {
    id: 'v3-exact-input-path',
    title: 'Uniswap v3 exactInput DAI to WETH to wstETH',
    request: 'withdraw 50 DAI and buy wstETH on Uniswap v3',
    output: SANDBOX_SYMBOLS.wsteth,
    source: 'real',
    extensions: ['E1', 'E2', 'E4'],
    proposal: () =>
      call(
        'uniswap-v3',
        'exactInput((bytes,address,uint256,uint256,uint256))',
        [
          {
            path: `${PLACEHOLDERS.v3PathPrefix}DAI,500,WETH,100,wstETH`,
            recipient: RECIPIENT,
            deadline: DEADLINE,
            amountIn: SPENDABLE,
            amountOutMinimum: '0',
          },
        ],
        'Route DAI to WETH to wstETH.',
      ),
  },
  {
    id: 'v2-lp-zap',
    title: 'Curated zap into the Uniswap V2 DAI/USDC LP',
    request: 'put 50 DAI into the Uniswap V2 DAI/USDC pool as liquidity',
    output: SANDBOX_SYMBOLS.v2Lp,
    source: 'real',
    extensions: ['E9'],
    proposal: () =>
      call(
        'uniswap-v2-zap',
        'zapIn(address,uint256,address,uint256,address)',
        [tok('DAI'), SPENDABLE, data('daiUsdcPair'), '0', RECIPIENT],
        'Zap DAI into the DAI/USDC pair.',
      ),
  },
  {
    id: 'balancer-swap',
    title: 'Balancer V2 Vault.swap',
    request: 'withdraw 50 DAI and swap it to USDC on Balancer',
    output: 'USDC',
    source: 'mock',
    extensions: ['E1', 'E2', 'E4'],
    proposal: () =>
      call(
        'balancer-v2',
        BALANCER_SWAP,
        [
          {
            poolId: data('daiUsdcPoolId'),
            kind: '0',
            assetIn: tok('DAI'),
            assetOut: tok('USDC'),
            amount: SPENDABLE,
            userData: '0x',
          },
          { sender: EXECUTOR, fromInternalBalance: false, recipient: RECIPIENT, toInternalBalance: false },
          '0',
          DEADLINE,
        ],
        'A GIVEN_IN single swap.',
      ),
  },
  {
    id: 'morpho-blue-supply',
    title: 'Morpho Blue supply to the DAI/wstETH market',
    request: 'lend 50 DAI on Morpho Blue',
    output: SANDBOX_SYMBOLS.morphoPosition,
    source: 'real',
    extensions: ['E1', 'E4', 'E7'],
    proposal: () =>
      call(
        'morpho-blue',
        'supply((address,address,address,address,uint256),uint256,uint256,address,bytes)',
        [data('daiWstethMarket'), SPENDABLE, '0', RECIPIENT, '0x'],
        'Supply DAI on behalf of the user.',
      ),
  },
  {
    id: 'v3-range-mint',
    title: 'Uniswap v3 single-sided range position',
    request: 'open a Uniswap v3 DAI/USDC range position with 50 DAI that only needs DAI',
    output: SANDBOX_SYMBOLS.v3Position,
    source: 'real',
    extensions: ['E1', 'E2', 'E5', 'E6'],
    proposal: env => {
      const [tickLower, tickUpper] = daiOnlyRange(env);
      const [token0, token1] = env.daiIsToken0 ? ['DAI', 'USDC'] : ['USDC', 'DAI'];
      return call(
        'uniswap-v3-positions',
        V3_MINT,
        [
          {
            token0: tok(token0),
            token1: tok(token1),
            fee: '100',
            tickLower: String(tickLower),
            tickUpper: String(tickUpper),
            amount0Desired: env.daiIsToken0 ? SPENDABLE : '0',
            amount1Desired: env.daiIsToken0 ? '0' : SPENDABLE,
            amount0Min: '0',
            amount1Min: '0',
            recipient: RECIPIENT,
            deadline: DEADLINE,
          },
        ],
        'A range on the DAI side of the price, so it needs no USDC.',
      );
    },
  },
  {
    id: 'pendle-buy-pt',
    title: 'Pendle swapExactTokenForPt',
    request: 'lock in a fixed yield with 50 DAI on Pendle',
    output: SANDBOX_SYMBOLS.pt,
    source: 'mock',
    extensions: ['E1', 'E2', 'E10'],
    proposal: () =>
      call(
        'pendle',
        PENDLE_BUY_PT,
        [
          RECIPIENT,
          data('sUSDeMarket'),
          '0',
          data('defaultApprox'),
          {
            tokenIn: tok('DAI'),
            netTokenIn: SPENDABLE,
            tokenMintSy: tok('DAI'),
            pendleSwap: PLACEHOLDERS.none,
            swapData: data('noSwap'),
          },
          data('noLimitOrders'),
        ],
        'Buy PT with DAI and no aggregator.',
      ),
  },
  {
    id: 'merkle-claim',
    title: 'Merkle airdrop claim (spends no DAI)',
    request: 'withdraw 5 DAI and claim my OXA airdrop',
    output: SANDBOX_SYMBOLS.airdrop,
    source: 'real',
    extensions: ['E10'],
    proposal: () =>
      call(
        'oxa-airdrop',
        'claim(uint256,address,uint256,bytes32[])',
        [data('claimIndex'), RECIPIENT, data('claimAmount'), data('claimProof')],
        'Claim with the proof that the wallet fills.',
      ),
  },
  {
    id: 'universal-router',
    title: 'Uniswap Universal Router V3_SWAP_EXACT_IN through Permit2',
    request: 'withdraw 50 DAI and swap it to USDC with the Uniswap Universal Router',
    output: 'USDC',
    source: 'real',
    extensions: ['E2', 'E4', 'E8'],
    proposal: () =>
      call(
        'universal-router',
        'execute(bytes,bytes[],uint256)',
        [
          `${PLACEHOLDERS.commandsPrefix}V3_SWAP_EXACT_IN`,
          [
            {
              $encode: 'V3_SWAP_EXACT_IN',
              args: [RECIPIENT, SPENDABLE, '0', `${PLACEHOLDERS.v3PathPrefix}DAI,100,USDC`, true],
            },
          ],
          DEADLINE,
        ],
        'One exact-in v3 swap, paid through Permit2.',
      ),
  },
];

/** Reads the live values that the registry names and the plans depend on. */
export async function readSandboxLive(
  client: Pick<PublicClient, 'readContract'>,
  dai: Address,
  demo: AiCallSandboxDemo,
): Promise<AiCallSandboxLive & { daiIsToken0?: boolean }> {
  const vaults = demo.vaults ?? [];
  const apys = await Promise.all(
    vaults.map(v => client.readContract({ address: v.vault, abi: AiCallCuratorVaultAbi, functionName: 'apyBps' })),
  );
  const live: AiCallSandboxLive & { daiIsToken0?: boolean } = {
    apyBps: Object.fromEntries(vaults.map((v, i) => [v.id, apys[i]])),
  };
  if (demo.defi) {
    const pool = demo.defi.uniswapV3.daiUsdcPool;
    const [slot0, token0] = await Promise.all([
      client.readContract({ address: pool, abi: UniswapV3PoolAbi, functionName: 'slot0' }),
      client.readContract({ address: pool, abi: UniswapV3PoolAbi, functionName: 'token0' }),
    ]);
    live.daiUsdcTick = Number(slot0[1]);
    live.daiIsToken0 = getAddress(token0) === getAddress(dai);
  }
  return live;
}
