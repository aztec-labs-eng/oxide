import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { DepositGatewayAbi, DepositGatewayBytecode } from '../abis/DepositGateway.js';

/** Deploy one deposit gateway for one Portal and Account Registry. */
export async function deployDepositGateway(
  client: ExtendedViemWalletClient,
  portal: EthAddress,
  accountRegistry: EthAddress,
  adapters: readonly EthAddress[] = [],
): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, DepositGatewayAbi, DepositGatewayBytecode, [
    portal.toString(),
    accountRegistry.toString(),
    adapters.map(adapter => adapter.toString()),
  ]);
  return address;
}
