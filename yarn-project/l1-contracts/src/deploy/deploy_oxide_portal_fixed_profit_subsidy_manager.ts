import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  OxidePortalFixedProfitSubsidyManagerAbi,
  OxidePortalFixedProfitSubsidyManagerBytecode,
} from '../abis/OxidePortalFixedProfitSubsidyManager.js';

export async function deployOxidePortalFixedProfitSubsidyManager(
  client: ExtendedViemWalletClient,
  owner: EthAddress,
  portal: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(
    client,
    OxidePortalFixedProfitSubsidyManagerAbi,
    OxidePortalFixedProfitSubsidyManagerBytecode,
    [owner.toString(), portal.toString()],
  );
  return address;
}
