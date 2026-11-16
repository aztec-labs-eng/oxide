import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import { keccak256 } from 'viem';

import { StablecoinWithdrawalExecutorAbi } from '../abis/StablecoinWithdrawalExecutor.js';
import {
  StablecoinWithdrawalSubsidyAbi,
  StablecoinWithdrawalSubsidyBytecode,
} from '../abis/StablecoinWithdrawalSubsidy.js';

/** Deploys the withdrawal subsidy of `executor`, a stablecoin withdrawal executor. The subsidy pays the withdrawals
 *  of that executor's Portal that a relayer sends through a contract with the code of `operationExecutor`. */
export async function deployStablecoinWithdrawalSubsidy(
  client: ExtendedViemWalletClient,
  owner: EthAddress,
  executor: EthAddress,
  operationExecutor: EthAddress,
  priceFeed: EthAddress,
): Promise<EthAddress> {
  const read = { address: executor.toString(), abi: StablecoinWithdrawalExecutorAbi } as const;
  const [token, portal, operationExecutorCode] = await Promise.all([
    client.readContract({ ...read, functionName: 'ASSET' }),
    client.readContract({ ...read, functionName: 'PORTAL' }),
    client.getCode({ address: operationExecutor.toString() }),
  ]);
  if (!operationExecutorCode) {
    throw new Error(`The OperationExecutor ${operationExecutor} has no code`);
  }
  const { address } = await deployL1Contract(
    client,
    StablecoinWithdrawalSubsidyAbi,
    StablecoinWithdrawalSubsidyBytecode,
    [owner.toString(), token, portal, executor.toString(), keccak256(operationExecutorCode), priceFeed.toString()],
  );
  return address;
}
