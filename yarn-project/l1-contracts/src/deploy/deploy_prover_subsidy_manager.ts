import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { ProverSubsidyManagerAbi, ProverSubsidyManagerBytecode } from '../abis/ProverSubsidyManager.js';

export async function deployProverSubsidyManager(
  client: ExtendedViemWalletClient,
  owner: EthAddress,
  portal: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, ProverSubsidyManagerAbi, ProverSubsidyManagerBytecode, [
    owner.toString(),
    portal.toString(),
  ]);
  return address;
}
