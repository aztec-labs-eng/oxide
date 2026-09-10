import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { DepositGatewayAbi, DepositGatewayBytecode } from '../abis/DepositGateway.js';

/** One rollup version's deposit gateway. It charges whatever fee its caller names out of the deposit that caller is
 *  making, so it pins none of its own; a blessed SIPA passes the immutable its implementation carries. */
export async function deployDepositGateway(
  client: ExtendedViemWalletClient,
  portal: EthAddress,
  nameRegistry: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, DepositGatewayAbi, DepositGatewayBytecode, [
    portal.toString(),
    nameRegistry.toString(),
  ]);
  return address;
}
