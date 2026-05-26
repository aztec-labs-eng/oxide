import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  UnprocessedMessageEscapeDoorVerifierAbi,
  UnprocessedMessageEscapeDoorVerifierBytecode,
} from '../abis/UnprocessedMessageEscapeDoorVerifier.js';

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
