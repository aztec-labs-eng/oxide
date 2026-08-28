import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  PlainWithdrawalSubsidyManagerAbi,
  PlainWithdrawalSubsidyManagerBytecode,
} from '../abis/PlainWithdrawalSubsidyManager.js';

/** Deploys one plain withdrawal subsidy manager for a Portal and executor. */
export async function deployPlainWithdrawalSubsidyManager(
  client: ExtendedViemWalletClient,
  owner: EthAddress,
  portal: EthAddress,
  executor: EthAddress,
  priceFeed: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(
    client,
    PlainWithdrawalSubsidyManagerAbi,
    PlainWithdrawalSubsidyManagerBytecode,
    [owner.toString(), portal.toString(), executor.toString(), priceFeed.toString()],
  );
  return address;
}
