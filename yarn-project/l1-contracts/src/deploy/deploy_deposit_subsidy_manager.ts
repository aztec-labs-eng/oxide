import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { DepositSubsidyManagerAbi, DepositSubsidyManagerBytecode } from '../abis/DepositSubsidyManager.js';

export async function deployDepositSubsidyManager(
  client: ExtendedViemWalletClient,
  owner: EthAddress,
  portal: EthAddress,
  // Transitional: the Portal no longer pins its Pool, so the manager takes the Pool directly. Gone with the Pool.
  pool: EthAddress,
  priceFeed: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, DepositSubsidyManagerAbi, DepositSubsidyManagerBytecode, [
    owner.toString(),
    portal.toString(),
    pool.toString(),
    priceFeed.toString(),
  ]);
  return address;
}
