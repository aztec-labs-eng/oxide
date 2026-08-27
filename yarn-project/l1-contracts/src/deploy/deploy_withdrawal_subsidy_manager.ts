import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { WithdrawalSubsidyManagerAbi, WithdrawalSubsidyManagerBytecode } from '../abis/WithdrawalSubsidyManager.js';

export async function deployWithdrawalSubsidyManager(
  client: ExtendedViemWalletClient,
  owner: EthAddress,
  portal: EthAddress,
  plainWithdrawalExecutor: EthAddress,
  priceFeed: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, WithdrawalSubsidyManagerAbi, WithdrawalSubsidyManagerBytecode, [
    owner.toString(),
    portal.toString(),
    plainWithdrawalExecutor.toString(),
    priceFeed.toString(),
  ]);
  return address;
}
