import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  FrozenNotesEscapeDoorVerifierAbi,
  FrozenNotesEscapeDoorVerifierBytecode,
} from '../abis/FrozenNotesEscapeDoorVerifier.js';
import { recordContract } from '../verify/recorder.js';
import type { DeploymentRecorder } from '../verify/types.js';

/**
 * Deploys the auto-generated Honk verifier specialised for the
 * `frozen_notes_escape_door` circuit. This is the verifier the portal calls from
 * `withdrawFrozenNotes`; pass its address as `frozenNotesEscapeDoorVerifier` in the TEEPortal constructor.
 */
export async function deployFrozenNotesEscapeDoorVerifier(
  client: ExtendedViemWalletClient,
  record?: DeploymentRecorder,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(
    client,
    FrozenNotesEscapeDoorVerifierAbi,
    FrozenNotesEscapeDoorVerifierBytecode,
  );
  // The generated file is `FrozenNotesEscapeDoorVerifier.sol` but bb names the contract `HonkVerifier`.
  recordContract(record, {
    name: 'FrozenNotesEscapeDoorVerifier',
    fqn: 'src/oxide/generated/FrozenNotesEscapeDoorVerifier.sol:HonkVerifier',
    address,
    abi: FrozenNotesEscapeDoorVerifierAbi,
  });
  return address;
}
