import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  StablecoinWithdrawalExecutorAbi,
  StablecoinWithdrawalExecutorBytecode,
} from '../abis/StablecoinWithdrawalExecutor.js';

export async function deployStablecoinWithdrawalExecutor(
  client: ExtendedViemWalletClient,
  portal: EthAddress,
  fee: bigint,
  feeBeneficiary: EthAddress,
  priceFeed: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(
    client,
    StablecoinWithdrawalExecutorAbi,
    StablecoinWithdrawalExecutorBytecode,
    [portal.toString(), fee, feeBeneficiary.toString(), priceFeed.toString()],
  );
  return address;
}
