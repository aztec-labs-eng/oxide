import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  FrozenNotesRefundVerifierAbi,
  FrozenNotesRefundVerifierBytecode,
  FrozenNotesRefundVerifierLinkReferences,
} from '../abis/FrozenNotesRefundVerifier.js';
import { FrozenNotesRelationsLibAbi, FrozenNotesRelationsLibBytecode } from '../abis/FrozenNotesRelationsLib.js';

/// Deploys the Honk verifier for the `frozen_notes_refund` circuit, plus the `RelationsLib` it links against.
export async function deployFrozenNotesRefundVerifier(client: ExtendedViemWalletClient): Promise<EthAddress> {
  const { address } = await deployL1Contract(
    client,
    FrozenNotesRefundVerifierAbi,
    FrozenNotesRefundVerifierBytecode,
    [],
    {
      libraries: {
        linkReferences: FrozenNotesRefundVerifierLinkReferences,
        libraryCode: {
          RelationsLib: {
            name: 'RelationsLib',
            contractAbi: FrozenNotesRelationsLibAbi,
            contractBytecode: FrozenNotesRelationsLibBytecode,
          },
        },
      },
    },
  );
  return address;
}
