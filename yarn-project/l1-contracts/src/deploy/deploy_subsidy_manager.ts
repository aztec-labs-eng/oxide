import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { SubsidyManagerAbi, SubsidyManagerBytecode } from '../abis/SubsidyManager.js';

export async function deploySubsidyManager(
  client: ExtendedViemWalletClient,
  owner: EthAddress,
  portal: EthAddress,
  sweepGas: bigint,
  priceFeed: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, SubsidyManagerAbi, SubsidyManagerBytecode, [
    owner.toString(),
    portal.toString(),
    sweepGas,
    priceFeed.toString(),
  ]);
  return address;
}
