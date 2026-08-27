// High-level reader for any deposit-flow subsidy manager.
import type { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type GetContractReturnType, type Hex, encodeFunctionData, getContract, hexToBytes } from 'viem';

import { DepositSubsidyManagerAbi } from './artifacts.js';

/** Inputs for `DepositSubsidyManager.sweepWithRefund(SweepParams)`: the clone args plus the sweep payload.
 *  The entry derives `intentHash` from `intentData`, deploys the clone when absent, and refunds `msg.sender`. */
export interface SweepWithRefundParams {
  factory: Hex;
  implementation: Hex;
  recoveryAddress: Hex;
  rollupVersion: bigint;
  depositPool: Hex;
  depositFeeStore: Hex;
  resweepable: boolean;
  token: Hex;
  intentData: Hex;
  proofs: Hex;
}

/** `sweepWithRefund(...)` calldata; the tx must be sent top-level from a codeless EOA or the entry reverts. */
export function encodeSweepWithRefund(params: SweepWithRefundParams): Hex {
  return encodeFunctionData({
    abi: DepositSubsidyManagerAbi,
    functionName: 'sweepWithRefund',
    args: [params],
  });
}

/** EIP-7623 calldata tokens of `data`: zeros + 4x nonzeros. Mirrors the manager's on-chain meter. */
export function calldataTokens(data: Hex): bigint {
  const bytes = hexToBytes(data);
  let nonzero = 0n;
  for (const b of bytes) {
    if (b !== 0) {
      nonzero++;
    }
  }
  return BigInt(bytes.length) + 3n * nonzero;
}

/// TS Wrapper around DepositSubsidyManager.sol
export class DepositSubsidyManagerContract {
  public readonly address: EthAddress;
  private readonly manager: GetContractReturnType<typeof DepositSubsidyManagerAbi, ViemClient>;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    this.address = EthAddress.fromString(address);
    this.manager = getContract({ address, abi: DepositSubsidyManagerAbi, client });
  }

  getContract(): GetContractReturnType<typeof DepositSubsidyManagerAbi, ViemClient> {
    return this.manager;
  }

  /** The Pool's inner quote: `gasUsed` is the Pool-measured execution of the deposit. */
  async depositSubsidy(portal: EthAddress, token: EthAddress, fee: bigint, gasUsed: bigint): Promise<bigint> {
    return await this.manager.read.depositSubsidy([portal.toString(), token.toString(), fee, gasUsed]);
  }

  /** The top-level entry's quote: calldata tokens plus measured execution, priced and capped on-chain. */
  async refundQuote(tokens: bigint, execGas: bigint, fee: bigint): Promise<bigint> {
    return await this.manager.read.refundQuote([tokens, execGas, fee]);
  }
}
