import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { EscapeDoorVerifierAbi, EscapeDoorVerifierBytecode } from '../abis/EscapeDoorVerifier.js';

/**
 * Deploys the auto-generated Honk verifier specialised for the
 * `asserted_token_escape_door` circuit. This is the verifier the portal calls from
 * `withdrawFrozenNotes`; pass its address as `forcedExitVerifier` in the TEEPortal constructor.
 */
export async function deployEscapeDoorVerifier(client: ExtendedViemWalletClient): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, EscapeDoorVerifierAbi, EscapeDoorVerifierBytecode);
  return address;
}
