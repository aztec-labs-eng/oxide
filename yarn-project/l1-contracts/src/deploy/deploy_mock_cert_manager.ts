import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { MockCertManagerAbi, MockCertManagerBytecode } from '../abis/MockCertManager.js';

/** Deploys the no-arg `MockCertManager` and returns its L1 address. */
export async function deployMockCertManager(client: ExtendedViemWalletClient): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, MockCertManagerAbi, MockCertManagerBytecode);
  return address;
}
