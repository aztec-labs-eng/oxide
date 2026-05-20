import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  UnprocessedMessageEscapeDoorVerifierAbi,
  UnprocessedMessageEscapeDoorVerifierBytecode,
} from '../abis/UnprocessedMessageEscapeDoorVerifier.js';

/**
 * Deploys the auto-generated Honk verifier specialised for the
 * `unprocessed_message_escape_door` circuit. This is the verifier the portal calls from
 * `withdrawUnprocessedMessage`; pass its address as `unprocessedMessageEscapeDoorVerifier` in the
 * TEEPortal constructor.
 */
export async function deployUnprocessedMessageEscapeDoorVerifier(
  client: ExtendedViemWalletClient,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(
    client,
    UnprocessedMessageEscapeDoorVerifierAbi,
    UnprocessedMessageEscapeDoorVerifierBytecode,
  );
  return address;
}
