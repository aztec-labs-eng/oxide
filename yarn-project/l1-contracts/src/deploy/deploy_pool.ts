import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { PoolAbi, PoolBytecode } from '../abis/Pool.js';

export async function deployPool(
  client: ExtendedViemWalletClient,
  rollup: EthAddress,
  owner: EthAddress,
  registrationController: EthAddress,
  sipaFactory: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, PoolAbi, PoolBytecode, [
    rollup.toString(),
    owner.toString(),
    registrationController.toString(),
    sipaFactory.toString(),
  ]);
  return address;
}
