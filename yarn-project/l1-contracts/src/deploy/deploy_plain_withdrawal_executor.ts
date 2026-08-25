import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { PlainWithdrawalExecutorAbi, PlainWithdrawalExecutorBytecode } from '../abis/PlainWithdrawalExecutor.js';

export async function deployPlainWithdrawalExecutor(client: ExtendedViemWalletClient): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, PlainWithdrawalExecutorAbi, PlainWithdrawalExecutorBytecode, []);
  return address;
}
