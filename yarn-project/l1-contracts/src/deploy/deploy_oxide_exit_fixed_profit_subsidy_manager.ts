import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  OxideExitFixedProfitSubsidyManagerAbi,
  OxideExitFixedProfitSubsidyManagerBytecode,
} from '../abis/OxideExitFixedProfitSubsidyManager.js';

export async function deployOxideExitFixedProfitSubsidyManager(
  client: ExtendedViemWalletClient,
  owner: EthAddress,
  portal: EthAddress,
  priceFeed: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(
    client,
    OxideExitFixedProfitSubsidyManagerAbi,
    OxideExitFixedProfitSubsidyManagerBytecode,
    [owner.toString(), portal.toString(), priceFeed.toString()],
  );
  return address;
}
