import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  FrozenNotesEscapeDoorVerifierAbi,
  FrozenNotesEscapeDoorVerifierBytecode,
} from '../abis/FrozenNotesEscapeDoorVerifier.js';

/**
 * Deploys the auto-generated Honk verifier specialised for the
 * `frozen_notes_escape_door` circuit. This is the verifier the portal calls from
 * `withdrawFrozenNotes`; pass its address as `frozenNotesEscapeDoorVerifier` in the TEEPortal constructor.
 */
export async function deployFrozenNotesEscapeDoorVerifier(client: ExtendedViemWalletClient): Promise<EthAddress> {
  const { address } = await deployL1Contract(
    client,
    FrozenNotesEscapeDoorVerifierAbi,
    FrozenNotesEscapeDoorVerifierBytecode,
  );
  return address;
}
