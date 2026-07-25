import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { NitroValidatorAbi, NitroValidatorBytecode } from '../abis/NitroValidator.js';

export async function deployNitroValidator(
  client: ExtendedViemWalletClient,
  certManager: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, NitroValidatorAbi, NitroValidatorBytecode, [
    certManager.toString(),
  ]);
  return address;
}
