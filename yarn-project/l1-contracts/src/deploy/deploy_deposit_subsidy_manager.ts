import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { DepositSubsidyManagerAbi, DepositSubsidyManagerBytecode } from '../abis/DepositSubsidyManager.js';

export async function deployDepositSubsidyManager(
  client: ExtendedViemWalletClient,
  owner: EthAddress,
  depositRouter: EthAddress,
  portal: EthAddress,
  priceFeed: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, DepositSubsidyManagerAbi, DepositSubsidyManagerBytecode, [
    owner.toString(),
    depositRouter.toString(),
    portal.toString(),
    priceFeed.toString(),
  ]);
  return address;
}
