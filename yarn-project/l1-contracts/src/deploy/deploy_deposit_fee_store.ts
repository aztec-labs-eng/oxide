import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { DepositFeeStoreAbi, DepositFeeStoreBytecode } from '../abis/DepositFeeStore.js';

/** Deploys a DepositFeeStore serving the constant deposit fee. */
export async function deployDepositFeeStore(client: ExtendedViemWalletClient): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, DepositFeeStoreAbi, DepositFeeStoreBytecode, []);
  return address;
}
