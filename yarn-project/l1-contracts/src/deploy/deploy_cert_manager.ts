import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { CertManagerAbi, CertManagerBytecode } from '../abis/CertManager.js';
import { recordContract } from '../verify/recorder.js';
import type { DeploymentRecorder } from '../verify/types.js';

/**
 * Deploys the production `CertManager` (Oxide fork under `src/oxide/lib/`). No constructor
 * args — caller seeds it post-deploy by calling `verifyCACert` on each AWS Nitro root cert
 * that should be trusted.
 */
export async function deployCertManager(
  client: ExtendedViemWalletClient,
  record?: DeploymentRecorder,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, CertManagerAbi, CertManagerBytecode);
  recordContract(record, {
    name: 'CertManager',
    fqn: 'src/oxide/lib/CertManager.sol:CertManager',
    address,
    abi: CertManagerAbi,
  });
  return address;
}
