import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  CappedTipMatchSubsidyManagerAbi,
  CappedTipMatchSubsidyManagerBytecode,
} from '../abis/CappedTipMatchSubsidyManager.js';

export async function deployCappedTipMatchSubsidyManager(
  client: ExtendedViemWalletClient,
  owner: EthAddress,
  portal: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(
    client,
    CappedTipMatchSubsidyManagerAbi,
    CappedTipMatchSubsidyManagerBytecode,
    [owner.toString(), portal.toString()],
  );
  return address;
}
