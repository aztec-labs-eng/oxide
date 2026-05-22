import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { NitroValidatorAbi, NitroValidatorBytecode } from '../abis/NitroValidator.js';
import { recordContract } from '../verify/recorder.js';
import type { DeploymentRecorder } from '../verify/types.js';

/**
 * Deploys the production `NitroValidator` (Oxide fork under `src/oxide/lib/`), bound to a
 * pre-deployed `CertManager`. The portal hands `_attestationTbs` + `_signature` straight to this
 * validator's `validateAttestation` at every `registerTee` call.
 */
export async function deployNitroValidator(
  client: ExtendedViemWalletClient,
  certManager: EthAddress,
  record?: DeploymentRecorder,
): Promise<EthAddress> {
  const constructorArgs = [certManager.toString()];
  const { address } = await deployL1Contract(client, NitroValidatorAbi, NitroValidatorBytecode, constructorArgs);
  recordContract(record, {
    name: 'NitroValidator',
    fqn: 'src/oxide/lib/NitroValidator.sol:NitroValidator',
    address,
    abi: NitroValidatorAbi,
    args: constructorArgs,
  });
  return address;
}
