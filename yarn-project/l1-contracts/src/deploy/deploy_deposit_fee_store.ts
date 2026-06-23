import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { DepositFeeStoreAbi, DepositFeeStoreBytecode } from '../abis/DepositFeeStore.js';

/** Deploys a resolver-owned DepositFeeStore. */
export async function deployDepositFeeStore(client: ExtendedViemWalletClient, owner: EthAddress): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, DepositFeeStoreAbi, DepositFeeStoreBytecode, [owner.toString()]);
  return address;
}
