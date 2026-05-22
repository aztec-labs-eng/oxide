import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  FrozenMessageEscapeDoorVerifierAbi,
  FrozenMessageEscapeDoorVerifierBytecode,
  FrozenMessageEscapeDoorVerifierLinkReferences,
} from '../abis/FrozenMessageEscapeDoorVerifier.js';
import { FrozenMessageRelationsLibAbi, FrozenMessageRelationsLibBytecode } from '../abis/FrozenMessageRelationsLib.js';

/**
 * Deploys the auto-generated Honk verifier specialised for the
 * `frozen_message_escape_door` circuit. This is the verifier the portal calls from
 * `withdrawFrozenMessage`; pass its address as `frozenMessageEscapeDoorVerifier` in the
 * TEEPortal constructor.
 *
 * The verifier delegates relation-evaluation accumulation to an `external pure` library
 * (`RelationsLib`) co-located in the same .sol file. The Solidity compiler emits the library as
 * a separate deployable contract and leaves a `__$<hash>$__` placeholder in the verifier bytecode;
 * `deployL1Contract` deploys the library first when `libraries` is provided and patches the
 * placeholder before sending the verifier deploy tx.
 */
export async function deployFrozenMessageEscapeDoorVerifier(client: ExtendedViemWalletClient): Promise<EthAddress> {
  const { address } = await deployL1Contract(
    client,
    FrozenMessageEscapeDoorVerifierAbi,
    FrozenMessageEscapeDoorVerifierBytecode,
    [],
    {
      libraries: {
        linkReferences: FrozenMessageEscapeDoorVerifierLinkReferences,
        libraryCode: {
          RelationsLib: {
            name: 'RelationsLib',
            contractAbi: FrozenMessageRelationsLibAbi,
            contractBytecode: FrozenMessageRelationsLibBytecode,
          },
        },
      },
    },
  );
  return address;
}
