import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  FrozenMessageEscapeDoorVerifierAbi,
  FrozenMessageEscapeDoorVerifierBytecode,
} from '../abis/FrozenMessageEscapeDoorVerifier.js';
import { recordContract } from '../verify/recorder.js';
import type { DeploymentRecorder } from '../verify/types.js';

/**
 * Deploys the auto-generated Honk verifier specialised for the
 * `frozen_message_escape_door` circuit. This is the verifier the portal calls from
 * `withdrawFrozenMessage`; pass its address as `frozenMessageEscapeDoorVerifier` in the
 * TEEPortal constructor.
 */
export async function deployFrozenMessageEscapeDoorVerifier(
  client: ExtendedViemWalletClient,
  record?: DeploymentRecorder,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(
    client,
    FrozenMessageEscapeDoorVerifierAbi,
    FrozenMessageEscapeDoorVerifierBytecode,
  );
  // The generated file is `FrozenMessageEscapeDoorVerifier.sol` but bb names the contract `HonkVerifier`.
  recordContract(record, {
    name: 'FrozenMessageEscapeDoorVerifier',
    fqn: 'src/oxide/generated/FrozenMessageEscapeDoorVerifier.sol:HonkVerifier',
    address,
    abi: FrozenMessageEscapeDoorVerifierAbi,
  });
  return address;
}
