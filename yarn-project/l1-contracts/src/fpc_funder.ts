// High-level reader/submitter for a deployed FPCFunder. See engineering-design-docs/fpc_funding.md.
import type { ViemClient } from '@aztec/ethereum/types';
import { memoize } from '@aztec/foundation/decorators';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type Abi, type GetContractReturnType, type Hex, encodeFunctionData, getContract } from 'viem';

import { FPCFunderAbi } from './artifacts.js';

/** One hop of a Uniswap v4 multi-hop route (mirrors the Solidity `PathKey`). */
export interface FpcFunderPathKey {
  intermediateCurrency: Hex;
  fee: number;
  tickSpacing: number;
  hooks: Hex;
  hookData: Hex;
}

/** Arguments for `swapToFeeJuiceAndDeposit` (mirrors the Solidity `IFPCFunder.SwapArgs`). */
export interface FpcFunderSwapArgs {
  path: FpcFunderPathKey[];
  amountOutMinimum: bigint;
  minBounty: bigint;
}

export class FPCFunderContract {
  public readonly address: EthAddress;
  private readonly funder: GetContractReturnType<typeof FPCFunderAbi, ViemClient>;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    this.address = EthAddress.fromString(address);
    this.funder = getContract({ address, abi: FPCFunderAbi, client });
  }

  @memoize
  async bold(): Promise<EthAddress> {
    return EthAddress.fromString(await this.funder.read.BOLD());
  }

  @memoize
  async aztec(): Promise<EthAddress> {
    return EthAddress.fromString(await this.funder.read.AZTEC());
  }

  /** The portal-token bounty a `swapToFeeJuiceAndDeposit` landing now would pay its caller. */
  getBounty(): Promise<bigint> {
    return this.funder.read.getBounty();
  }

  /** The current bounty percentage in bps (floor 100 .. cap 2000). */
  currentBountyBps(): Promise<bigint> {
    return this.funder.read.currentBountyBps();
  }

  /** Calldata for `swapToFeeJuiceAndDeposit`, for gas estimation and submission through L1TxUtils. */
  encodeSwapToFeeJuiceAndDeposit(args: FpcFunderSwapArgs): Hex {
    // The `as Abi` widening sidesteps viem's deep literal inference on the nested PathKey[] tuple, which
    // rejects structurally-correct args as `never` at this nesting depth.
    return encodeFunctionData({
      abi: FPCFunderAbi as Abi,
      functionName: 'swapToFeeJuiceAndDeposit',
      args: [
        {
          path: args.path.map(hop => ({
            intermediateCurrency: hop.intermediateCurrency,
            fee: hop.fee,
            tickSpacing: hop.tickSpacing,
            hooks: hop.hooks,
            hookData: hop.hookData,
          })),
          amountOutMinimum: args.amountOutMinimum,
          minBounty: args.minBounty,
        },
      ],
    });
  }
}
