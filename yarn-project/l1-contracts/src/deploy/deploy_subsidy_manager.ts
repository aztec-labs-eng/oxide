import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { SubsidyManagerAbi, SubsidyManagerBytecode } from '../abis/SubsidyManager.js';

/**
 * Deploys the `SubsidyManager`. The Pool reads per-withdrawal subsidy and the per-token
 * minimum processor reward from this contract while processing batches, then settles the
 * accumulated subsidy through it once per batch. The simple version returns 0 from every
 * query and holds no budget — governance configuration lands in a follow-up task.
 */
export async function deploySubsidyManager(client: ExtendedViemWalletClient): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, SubsidyManagerAbi, SubsidyManagerBytecode, []);
  return address;
}
