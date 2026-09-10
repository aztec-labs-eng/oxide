import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { DepositSubsidyManagerAbi, DepositSubsidyManagerBytecode } from '../abis/DepositSubsidyManager.js';

/** `depositGateway` is the version's DepositGateway the manager sweeps SIPAs through. `sipaFactory` is the
 *  environment's permanent factory: the manager asks it, and only it, whether the SIPA it is about to sweep for is
 *  blessed. It is passed explicitly because the manager does not read it off the gateway. */
export async function deployDepositSubsidyManager(
  client: ExtendedViemWalletClient,
  owner: EthAddress,
  depositGateway: EthAddress,
  priceFeed: EthAddress,
  sipaFactory: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, DepositSubsidyManagerAbi, DepositSubsidyManagerBytecode, [
    owner.toString(),
    depositGateway.toString(),
    priceFeed.toString(),
    sipaFactory.toString(),
  ]);
  return address;
}
