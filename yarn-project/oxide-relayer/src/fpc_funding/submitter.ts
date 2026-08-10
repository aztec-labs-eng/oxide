// Quote, price, and submit `FPCFunder.swapToFeeJuiceAndDeposit` when the bounty beats gas + min profit.
import type { ViemPublicClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { type Logger, createLogger } from '@aztec/foundation/log';

import { FPCFunderContract, type FpcFunderPathKey } from '@oxide/l1-contracts';

import type { QueuedL1TxUtils } from '@atlatl/atlatl-js';
import type { Abi } from 'viem';

import { estimateBounty, evaluateProfit } from './profitability.js';

/** Chainlink AggregatorV3 fragment, read TS-side over RPC — pricing is never consulted on-chain. */
const AGGREGATOR_V3_ABI = [
  {
    type: 'function',
    name: 'latestRoundData',
    stateMutability: 'view',
    inputs: [],
    outputs: [
      { name: 'roundId', type: 'uint80' },
      { name: 'answer', type: 'int256' },
      { name: 'startedAt', type: 'uint256' },
      { name: 'updatedAt', type: 'uint256' },
      { name: 'answeredInRound', type: 'uint80' },
    ],
  },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
] as const;

/** v4 Quoter fragment for multi-hop exact-input quotes (eth_call simulation only, never submitted). */
const V4_QUOTER_ABI = [
  {
    type: 'function',
    name: 'quoteExactInput',
    stateMutability: 'nonpayable',
    inputs: [
      {
        name: 'params',
        type: 'tuple',
        components: [
          { name: 'exactCurrency', type: 'address' },
          {
            name: 'path',
            type: 'tuple[]',
            components: [
              { name: 'intermediateCurrency', type: 'address' },
              { name: 'fee', type: 'uint24' },
              { name: 'tickSpacing', type: 'int24' },
              { name: 'hooks', type: 'address' },
              { name: 'hookData', type: 'bytes' },
            ],
          },
          { name: 'exactAmount', type: 'uint128' },
        ],
      },
    ],
    outputs: [
      { name: 'amountOut', type: 'uint256' },
      { name: 'gasEstimate', type: 'uint256' },
    ],
  },
  // Widened to `Abi`: viem's deep literal inference on the nested PathKey tuple rejects structurally-correct
  // args as `never`; the result is cast at the call site instead.
] as const satisfies Abi as Abi;

/** A candidate hop the submitter tries between the portal token and AZTEC. */
export interface IntermediateHop {
  currency: EthAddress;
  /** Pool fee tier and tick spacing of both legs, e.g. 500/10 and 3000/60. */
  boldLegFee: number;
  boldLegTickSpacing: number;
  aztecLegFee: number;
  aztecLegTickSpacing: number;
}

export interface FpcFundingSubmitterConfig {
  publicClient: ViemPublicClient;
  /** Undefined runs read-only: quotes and profitability are logged but nothing is submitted. */
  l1TxUtils?: QueuedL1TxUtils;
  fpcFunder: EthAddress;
  quoter: EthAddress;
  intermediates: IntermediateHop[];
  ethUsdFeed: EthAddress;
  /** Optional; the portal token is treated as exactly $1 when absent. */
  boldUsdFeed?: EthAddress;
  /** 1e18-fixed-point USD minimum net profit per landed call. */
  minProfitUsd: bigint;
  /** Slippage tolerance applied to the quoted output for `amountOutMinimum`. */
  slippageBps: number;
  logger?: Logger;
}

interface RouteQuote {
  path: FpcFunderPathKey[];
  amountOut: bigint;
}

export class FpcFundingSubmitter {
  private readonly log: Logger;
  private readonly funder: FPCFunderContract;

  constructor(private readonly config: FpcFundingSubmitterConfig) {
    this.log = config.logger ?? createLogger('oxide-relayer:fpc-funding-submitter');
    this.funder = new FPCFunderContract(config.publicClient, config.fpcFunder);
  }

  /** One poll tick: check the bounty, quote the best route, evaluate profit, submit when worth it. */
  async runOnce(): Promise<void> {
    const bounty = await estimateBounty(this.config.publicClient, this.config.fpcFunder);
    if (bounty === 0n) {
      return; // Empty pool: cheapest possible idle tick.
    }

    const bold = await this.funder.bold();
    const aztec = await this.funder.aztec();
    const boldBalance = await this.balanceOf(bold, this.config.fpcFunder);
    const swappedIn = boldBalance - bounty;
    if (swappedIn <= 0n) {
      return;
    }

    const quote = await this.bestRoute(bold, aztec, swappedIn);
    if (!quote) {
      this.log.warn('No viable route to AZTEC; skipping tick', { event: 'fpc_funding_no_route' });
      return;
    }
    const amountOutMinimum = (quote.amountOut * BigInt(10_000 - this.config.slippageBps)) / 10_000n;

    const call = this.funder.encodeSwapToFeeJuiceAndDeposit({
      path: quote.path,
      amountOutMinimum,
      minBounty: bounty, // A lost race lands below this and reverts in the funder's fail-fast check.
    });

    const gas = await this.config.publicClient.estimateGas({
      account: this.config.l1TxUtils?.getSenderAddress().toString() as `0x${string}` | undefined,
      to: this.config.fpcFunder.toString(),
      data: call,
    });
    const gasPrice = await this.config.publicClient.getGasPrice();
    const gasCostUsd = await this.weiToUsd(gas * gasPrice);
    const bountyUsd = await this.boldToUsd(bounty);

    if (!evaluateProfit(bountyUsd, gasCostUsd, this.config.minProfitUsd)) {
      this.log.debug('FPC funding call not yet profitable', {
        event: 'fpc_funding_unprofitable',
        bountyUsd: bountyUsd.toString(),
        gasCostUsd: gasCostUsd.toString(),
      });
      return;
    }

    if (!this.config.l1TxUtils) {
      this.log.info('Read-only mode: profitable FPC funding call not submitted', { event: 'fpc_funding_read_only' });
      return;
    }

    const { txHash } = await this.config.l1TxUtils.sendTransactionWithGasPrice(
      { to: this.config.fpcFunder.toString(), data: call },
      { gasLimit: (gas * 12n) / 10n },
      { maxFeePerGas: gasPrice, maxPriorityFeePerGas: gasPrice / 10n },
    );
    this.log.info('Submitted FPC funding swap+deposit', {
      event: 'fpc_funding_submitted',
      txHash,
      bounty: bounty.toString(),
      amountOutMinimum: amountOutMinimum.toString(),
    });
  }

  /** Quote every configured intermediate (and the direct pool, were one to exist later) and keep the best. */
  private async bestRoute(bold: EthAddress, aztec: EthAddress, amountIn: bigint): Promise<RouteQuote | undefined> {
    let best: RouteQuote | undefined;
    for (const hop of this.config.intermediates) {
      const path: FpcFunderPathKey[] = [
        {
          intermediateCurrency: hop.currency.toString(),
          fee: hop.boldLegFee,
          tickSpacing: hop.boldLegTickSpacing,
          hooks: EthAddress.ZERO.toString(),
          hookData: '0x',
        },
        {
          intermediateCurrency: aztec.toString(),
          fee: hop.aztecLegFee,
          tickSpacing: hop.aztecLegTickSpacing,
          hooks: EthAddress.ZERO.toString(),
          hookData: '0x',
        },
      ];
      try {
        const { result } = await this.config.publicClient.simulateContract({
          address: this.config.quoter.toString(),
          abi: V4_QUOTER_ABI,
          functionName: 'quoteExactInput',
          args: [{ exactCurrency: bold.toString(), path, exactAmount: amountIn }],
        });
        const [amountOut] = result as unknown as [bigint, bigint];
        if (!best || amountOut > best.amountOut) {
          best = { path, amountOut };
        }
      } catch {
        // No pool / no liquidity on this intermediate: try the next one.
      }
    }
    return best;
  }

  private async balanceOf(token: EthAddress, account: EthAddress): Promise<bigint> {
    return (await this.config.publicClient.readContract({
      address: token.toString(),
      abi: [
        {
          type: 'function',
          name: 'balanceOf',
          stateMutability: 'view',
          inputs: [{ type: 'address' }],
          outputs: [{ type: 'uint256' }],
        },
      ] as const,
      functionName: 'balanceOf',
      args: [account.toString()],
    })) as bigint;
  }

  /** Price `wei` in 1e18 USD via the TS-side Chainlink ETH/USD read. */
  private async weiToUsd(wei: bigint): Promise<bigint> {
    const { answer, decimals } = await this.readFeed(this.config.ethUsdFeed);
    return (wei * answer) / 10n ** BigInt(decimals);
  }

  /** Price a portal-token amount in 1e18 USD; $1 exactly when no BOLD feed is configured. */
  private async boldToUsd(amount: bigint): Promise<bigint> {
    if (!this.config.boldUsdFeed) {
      return amount;
    }
    const { answer, decimals } = await this.readFeed(this.config.boldUsdFeed);
    return (amount * answer) / 10n ** BigInt(decimals);
  }

  private async readFeed(feed: EthAddress): Promise<{ answer: bigint; decimals: number }> {
    const [, answer] = (await this.config.publicClient.readContract({
      address: feed.toString(),
      abi: AGGREGATOR_V3_ABI,
      functionName: 'latestRoundData',
    })) as unknown as [bigint, bigint, bigint, bigint, bigint];
    const decimals = (await this.config.publicClient.readContract({
      address: feed.toString(),
      abi: AGGREGATOR_V3_ABI,
      functionName: 'decimals',
    })) as number;
    if (answer <= 0n) {
      throw new Error(`price feed ${feed} returned a non-positive answer`);
    }
    return { answer, decimals };
  }
}
