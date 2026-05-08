import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { MockNitroValidatorAbi, MockNitroValidatorBytecode } from '../abis/MockNitroValidator.js';

/** Deploys the no-arg `MockNitroValidator` and returns its L1 address. */
export async function deployMockNitroValidator(client: ExtendedViemWalletClient): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, MockNitroValidatorAbi, MockNitroValidatorBytecode);
  return address;
}
