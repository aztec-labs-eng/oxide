import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  TEEPortalFixedProfitSubsidyManagerAbi,
  TEEPortalFixedProfitSubsidyManagerBytecode,
} from '../abis/TEEPortalFixedProfitSubsidyManager.js';

export async function deployTEEPortalFixedProfitSubsidyManager(
  client: ExtendedViemWalletClient,
  owner: EthAddress,
  portal: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(
    client,
    TEEPortalFixedProfitSubsidyManagerAbi,
    TEEPortalFixedProfitSubsidyManagerBytecode,
    [owner.toString(), portal.toString()],
  );
  return address;
}
