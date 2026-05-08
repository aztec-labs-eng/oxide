import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { CertManagerAbi, CertManagerBytecode } from '../abis/CertManager.js';

/**
 * Deploys the production `CertManager` from the `nitro-validator` submodule. No constructor
 * args — caller seeds it post-deploy by calling `verifyCACert` on each AWS Nitro root cert
 * that should be trusted.
 */
export async function deployCertManager(client: ExtendedViemWalletClient): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, CertManagerAbi, CertManagerBytecode);
  return address;
}
