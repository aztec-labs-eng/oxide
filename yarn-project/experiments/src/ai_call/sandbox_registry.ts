import { AiCallAavePoolAbi } from '@oxide/l1-contracts/abis/AiCallAavePool.js';
import { AiCallBalancerVaultAbi } from '@oxide/l1-contracts/abis/AiCallBalancerVault.js';
import { AiCallCometAbi } from '@oxide/l1-contracts/abis/AiCallComet.js';
import { AiCallCuratorVaultAbi } from '@oxide/l1-contracts/abis/AiCallCuratorVault.js';
import { AiCallCurveStablePoolAbi } from '@oxide/l1-contracts/abis/AiCallCurveStablePool.js';
import { AiCallLitePsmAbi } from '@oxide/l1-contracts/abis/AiCallLitePsm.js';
import { AiCallPendleRouterAbi } from '@oxide/l1-contracts/abis/AiCallPendleRouter.js';
import { AiCallSavingsDaiAbi } from '@oxide/l1-contracts/abis/AiCallSavingsDai.js';
import { AiCallV2ZapAbi } from '@oxide/l1-contracts/abis/AiCallV2Zap.js';
import { MerkleDistributorAbi } from '@oxide/l1-contracts/abis/MerkleDistributor.js';
import { MockDaiUsdsAbi } from '@oxide/l1-contracts/abis/MockDaiUsds.js';
import { MorphoBlueAbi } from '@oxide/l1-contracts/abis/MorphoBlue.js';
import { UniswapV2Router02Abi } from '@oxide/l1-contracts/abis/UniswapV2Router02.js';
import { UniswapV3PositionManagerAbi } from '@oxide/l1-contracts/abis/UniswapV3PositionManager.js';
import { UniswapV3SwapRouterAbi } from '@oxide/l1-contracts/abis/UniswapV3SwapRouter.js';
import { UniversalRouterAbi } from '@oxide/l1-contracts/abis/UniversalRouter.js';

import { type Abi, type Address, type Hex, getAddress, maxUint256, zeroAddress } from 'viem';

import { type AirdropClaim, airdropTree } from './merkle_tree.js';
import { PLACEHOLDERS } from './planner.js';
import type { CuratedToken, Registry, RegistryProtocol } from './registry.js';

/** A Morpho-style ERC-4626 vault over DAI. The vault contract is also its share token. */
export interface AiCallSandboxVault {
  id: string;
  name: string;
  symbol: string;
  vault: Address;
  market: Address;
}

/** Morpho Blue's `MarketParams`, as the manifest holds it. */
export interface MorphoMarketParams {
  loanToken: Address;
  collateralToken: Address;
  oracle: Address;
  irm: Address;
  /** A decimal string, because the manifest is JSON. */
  lltv: string;
}

/** The DeFi contracts that the sandbox deploys for the assistant. Real releases where practical, mocks otherwise. */
export interface AiCallSandboxDefi {
  weth: Address;
  wsteth: Address;
  usds: Address;
  uniswapV2: { factory: Address; router: Address; daiUsdcPair: Address };
  uniswapV3: {
    factory: Address;
    swapRouter: Address;
    positionManager: Address;
    daiUsdcPool: Address;
  };
  permit2: Address;
  universalRouter: Address;
  daiUsds: Address;
  aave: { pool: Address; aToken: Address };
  comet: Address;
  curve: Address;
  sdai: Address;
  litePsm: Address;
  balancer: { vault: Address; daiUsdcPoolId: Hex };
  pendle: { router: Address; market: Address; pt: Address };
  v2Zap: Address;
  morpho: { morpho: Address; market: MorphoMarketParams; marketId: Hex };
  /** Each claim amount is a decimal string, because the manifest is JSON. */
  airdrop: { distributor: Address; token: Address; claims: { account: Address; amount: string }[] };
}

/** What the sandbox deploy writes on the DAI manifest entry as `aiCallDemo`. */
export interface AiCallSandboxDemo {
  /** The real Uniswap V2 router. */
  router: Address;
  toggle: Address;
  usdc: Address;
  usdt: Address;
  vaults?: AiCallSandboxVault[];
  defi?: AiCallSandboxDefi;
}

/** Live values that the wallet reads from the chain for the planner, never from the model. */
export interface AiCallSandboxLive {
  /** Each curated vault's current APY, by vault id. */
  apyBps?: Record<string, bigint>;
  /** The current tick of the Uniswap v3 DAI/USDC pool. */
  daiUsdcTick?: number;
}

/** Uniswap Universal Router command codes that the registry curates. */
export const UNIVERSAL_ROUTER_COMMANDS = { V3_SWAP_EXACT_IN: 0x00 } as const;

const V3_SWAP_EXACT_IN_INPUT = [
  { name: 'recipient', type: 'address' },
  { name: 'amountIn', type: 'uint256' },
  { name: 'amountOutMin', type: 'uint256' },
  { name: 'path', type: 'bytes' },
  { name: 'payerIsUser', type: 'bool' },
] as const;

/** The Pendle defaults that the wallet fills: an on-chain search with no off-chain guess, and no limit orders. */
export const PENDLE_DEFAULTS = {
  approx: { guessMin: 0n, guessMax: maxUint256, guessOffchain: 0n, maxIteration: 256n, eps: 10n ** 14n },
  noSwap: { swapType: 0, extRouter: zeroAddress, extCalldata: '0x', needScale: false },
  noLimit: { limitRouter: zeroAddress, epsSkipMarket: 0n, normalFills: [], flashFills: [], optData: '0x' },
} as const;

/** Symbols of the curated sandbox output tokens, for the wallet's Receive list. */
export const SANDBOX_SYMBOLS = {
  eth: 'ETH',
  weth: 'WETH',
  wsteth: 'wstETH',
  usds: 'USDS',
  aToken: 'aEthDAI',
  comet: 'cDAIv3',
  curveLp: 'DAIUSDC-ng',
  sdai: 'sDAI',
  v2Lp: 'UNI-V2-DAI-USDC',
  v3Position: 'UNI-V3-POS',
  morphoPosition: 'mb-DAI-wstETH',
  pt: 'PT-sUSDe',
  airdrop: 'OXA',
} as const;

function percent(bps: bigint): string {
  return `${(Number(bps) / 100).toFixed(2)}%`;
}

function token(symbol: string, address: Address, decimals = 18, extra: Partial<CuratedToken> = {}): CuratedToken {
  return { symbol, address: getAddress(address), decimals, ...extra };
}

function protocol(
  id: string,
  name: string,
  address: Address,
  abi: unknown,
  actions: string[],
  extra: Partial<RegistryProtocol> = {},
): RegistryProtocol {
  return { id, name, address: getAddress(address), abi: abi as Abi, actions, ...extra };
}

/** The curated tokens of the DeFi contracts. */
function defiTokens(defi: AiCallSandboxDefi): CuratedToken[] {
  return [
    token(SANDBOX_SYMBOLS.eth, zeroAddress),
    token(SANDBOX_SYMBOLS.weth, defi.weth),
    token(SANDBOX_SYMBOLS.wsteth, defi.wsteth),
    token(SANDBOX_SYMBOLS.usds, defi.usds),
    token(SANDBOX_SYMBOLS.aToken, defi.aave.aToken),
    token(SANDBOX_SYMBOLS.comet, defi.comet),
    token(SANDBOX_SYMBOLS.curveLp, defi.curve),
    token(SANDBOX_SYMBOLS.sdai, defi.sdai),
    token(SANDBOX_SYMBOLS.v2Lp, defi.uniswapV2.daiUsdcPair),
    token(SANDBOX_SYMBOLS.v3Position, defi.uniswapV3.positionManager, 0, { kind: 'count' }),
    token(SANDBOX_SYMBOLS.morphoPosition, defi.morpho.morpho, 24, {
      query: { signature: 'position(bytes32,address)', args: [defi.morpho.marketId, PLACEHOLDERS.recipient] },
    }),
    token(SANDBOX_SYMBOLS.pt, defi.pendle.pt),
    token(SANDBOX_SYMBOLS.airdrop, defi.airdrop.token),
  ];
}

/** The curated protocols of the DeFi contracts. */
function defiProtocols(defi: AiCallSandboxDefi, live: AiCallSandboxLive): RegistryProtocol[] {
  const tick = live.daiUsdcTick === undefined ? '' : `, DAI/USDC 0.01% pool at tick ${live.daiUsdcTick}`;
  return [
    protocol('sky-dai-usds', 'Sky DAI to USDS converter (1:1)', defi.daiUsds, MockDaiUsdsAbi, [
      'daiToUsds(address,uint256)',
    ]),
    protocol('aave-v3', 'Aave v3 pool (supply DAI for aEthDAI)', defi.aave.pool, AiCallAavePoolAbi, [
      'supply(address,uint256,address,uint16)',
    ]),
    protocol('compound-v3', 'Compound v3 cDAIv3 market (base asset DAI)', defi.comet, AiCallCometAbi, [
      'supplyTo(address,address,uint256)',
    ]),
    protocol(
      'curve-dai-usdc',
      'Curve stableswap-ng DAI/USDC pool (coin 0 DAI, coin 1 USDC; the pool is its own LP token)',
      defi.curve,
      AiCallCurveStablePoolAbi,
      ['exchange(int128,int128,uint256,uint256,address)', 'add_liquidity(uint256[],uint256,address)'],
    ),
    protocol('sdai', 'Savings DAI (sDAI, ERC-4626 with a referral code)', defi.sdai, AiCallSavingsDaiAbi, [
      'deposit(uint256,address,uint16)',
    ]),
    protocol(
      'lite-psm',
      'Maker LitePSM USDC (buyGem pays an exact USDC amount for DAI)',
      defi.litePsm,
      AiCallLitePsmAbi,
      ['buyGem(address,uint256)'],
    ),
    protocol('uniswap-v3', `Uniswap v3 SwapRouter${tick}`, defi.uniswapV3.swapRouter, UniswapV3SwapRouterAbi, [
      'exactInputSingle((address,address,uint24,address,uint256,uint256,uint256,uint160))',
      'exactInput((bytes,address,uint256,uint256,uint256))',
    ]),
    protocol(
      'uniswap-v3-positions',
      `Uniswap v3 NonfungiblePositionManager${tick}`,
      defi.uniswapV3.positionManager,
      UniswapV3PositionManagerAbi,
      ['mint((address,address,uint24,int24,int24,uint256,uint256,uint256,uint256,address,uint256))'],
      { minGas: 1_000_000n },
    ),
    protocol(
      'uniswap-v2-zap',
      'Uniswap V2 zap (one token into a V2 LP position)',
      defi.v2Zap,
      AiCallV2ZapAbi,
      ['zapIn(address,uint256,address,uint256,address)'],
      { data: { daiUsdcPair: getAddress(defi.uniswapV2.daiUsdcPair) }, minGas: 600_000n },
    ),
    protocol(
      'balancer-v2',
      'Balancer V2 vault',
      defi.balancer.vault,
      AiCallBalancerVaultAbi,
      ['swap((bytes32,uint8,address,address,uint256,bytes),(address,bool,address,bool),uint256,uint256)'],
      { data: { daiUsdcPoolId: defi.balancer.daiUsdcPoolId } },
    ),
    protocol(
      'morpho-blue',
      'Morpho Blue (lend DAI in the DAI/wstETH market)',
      defi.morpho.morpho,
      MorphoBlueAbi,
      ['supply((address,address,address,address,uint256),uint256,uint256,address,bytes)'],
      { data: { daiWstethMarket: { ...defi.morpho.market, lltv: BigInt(defi.morpho.market.lltv) } }, minGas: 500_000n },
    ),
    protocol(
      'pendle',
      'Pendle router (buy PT-sUSDe for a fixed yield)',
      defi.pendle.router,
      AiCallPendleRouterAbi,
      [
        'swapExactTokenForPt(address,address,uint256,(uint256,uint256,uint256,uint256,uint256),(address,uint256,address,address,(uint8,address,bytes,bool)),(address,uint256,((uint256,uint256,uint256,uint8,address,address,address,address,uint256,uint256,uint256,bytes),bytes,uint256)[],((uint256,uint256,uint256,uint8,address,address,address,address,uint256,uint256,uint256,bytes),bytes,uint256)[],bytes))',
      ],
      {
        data: {
          sUSDeMarket: getAddress(defi.pendle.market),
          defaultApprox: PENDLE_DEFAULTS.approx,
          noSwap: PENDLE_DEFAULTS.noSwap,
          noLimitOrders: PENDLE_DEFAULTS.noLimit,
        },
      },
    ),
    protocol(
      'oxa-airdrop',
      'OXA airdrop (Uniswap MerkleDistributor; spends no DAI)',
      defi.airdrop.distributor,
      MerkleDistributorAbi,
      ['claim(uint256,address,uint256,bytes32[])'],
      { requestData: ['claimIndex', 'claimAmount', 'claimProof'] },
    ),
    protocol(
      'universal-router',
      'Uniswap Universal Router (pulls through Permit2)',
      defi.universalRouter,
      UniversalRouterAbi,
      ['execute(bytes,bytes[],uint256)'],
      {
        commands: UNIVERSAL_ROUTER_COMMANDS,
        encodings: { V3_SWAP_EXACT_IN: V3_SWAP_EXACT_IN_INPUT },
        permit2: getAddress(defi.permit2),
        minGas: 600_000n,
      },
    ),
  ];
}

/**
 * The sandbox's curated list. Mock USDC and USDT have 18 decimals there. Each vault's share token is curated, so the
 * output check of a deposit is a share balance delta. The model sees live values, such as a vault's APY, in the
 * protocol names, which the wallet builds from the chain.
 */
export function sandboxRegistry(dai: Address, demo: AiCallSandboxDemo, live: AiCallSandboxLive = {}): Registry {
  const vaults = demo.vaults ?? [];
  const apyBps = live.apyBps ?? {};
  return {
    tokens: [
      token('DAI', dai),
      token('USDC', demo.usdc),
      token('USDT', demo.usdt),
      ...vaults.map(v => token(v.symbol, v.vault)),
      ...(demo.defi ? defiTokens(demo.defi) : []),
    ],
    protocols: [
      protocol('uniswap-v2', 'Uniswap V2 router', demo.router, UniswapV2Router02Abi, [
        'swapExactTokensForTokens(uint256,uint256,address[],address,uint256)',
        'swapTokensForExactTokens(uint256,uint256,address[],address,uint256)',
        'swapExactTokensForETH(uint256,uint256,address[],address,uint256)',
      ]),
      ...vaults.map(v =>
        protocol(
          v.id,
          `${v.name} (ERC-4626 vault for DAI, shares ${v.symbol}` +
            (apyBps[v.id] === undefined ? ')' : `, current APY ${percent(apyBps[v.id])})`),
          v.vault,
          AiCallCuratorVaultAbi,
          ['deposit(uint256,address)'],
        ),
      ),
      ...(demo.defi ? defiProtocols(demo.defi, live) : []),
    ],
  };
}

/** The airdrop's claims, with the amounts as numbers. */
export function airdropClaims(defi: AiCallSandboxDefi): AirdropClaim[] {
  return defi.airdrop.claims.map(c => ({ account: getAddress(c.account), amount: BigInt(c.amount) }));
}

/** The data that the wallet fills for one request to `protocolId`, for example the recipient's airdrop proof. */
export function sandboxRequestData(
  demo: AiCallSandboxDemo,
  protocolId: string,
  recipient: Address,
): Record<string, unknown> | undefined {
  if (protocolId !== 'oxa-airdrop' || !demo.defi) {
    return undefined;
  }
  const { proofs } = airdropTree(airdropClaims(demo.defi));
  const claim = proofs.find(p => p.account === getAddress(recipient));
  return claim && { claimIndex: claim.index, claimAmount: claim.amount, claimProof: claim.proof };
}
