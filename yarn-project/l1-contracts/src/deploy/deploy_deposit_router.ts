import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { DepositRouterAbi, DepositRouterBytecode } from '../abis/DepositRouter.js';

export async function deployDepositRouter(
  client: ExtendedViemWalletClient,
  rollup: EthAddress,
  accountRegistry: EthAddress,
  portal: EthAddress,
  depositFee: bigint,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, DepositRouterAbi, DepositRouterBytecode, [
    rollup.toString(),
    accountRegistry.toString(),
    portal.toString(),
    depositFee,
  ]);
  return address;
}
