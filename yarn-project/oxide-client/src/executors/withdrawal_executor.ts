import type { EthAddress } from '@aztec-labs/aztec.js/addresses';

import { type PublicClient, parseAbi } from 'viem';

/** A fee-charging withdrawal executor and the fee that it takes from each withdrawal. */
export interface WithdrawalExecutor {
  address: EthAddress;
  fee: bigint;
}

/** `FeeChargingExecutorBase.FEE`, which every fee-charging executor has. */
const FEE_ABI = parseAbi(['function FEE() view returns (uint256)']);

/** Reads the fee that the fee-charging `executor` takes from each withdrawal. */
export function readWithdrawalFee(client: Pick<PublicClient, 'readContract'>, executor: EthAddress): Promise<bigint> {
  return client.readContract({ address: executor.toString(), abi: FEE_ABI, functionName: 'FEE' });
}
