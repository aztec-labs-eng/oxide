import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  FrozenDepositRefundVerifierAbi,
  FrozenDepositRefundVerifierBytecode,
  FrozenDepositRefundVerifierLinkReferences,
} from '../abis/FrozenDepositRefundVerifier.js';
import { FrozenDepositRelationsLibAbi, FrozenDepositRelationsLibBytecode } from '../abis/FrozenDepositRelationsLib.js';

/// Deploys the Honk verifier for the `frozen_deposit_refund` circuit, plus the `RelationsLib` it links against.
export async function deployFrozenDepositRefundVerifier(client: ExtendedViemWalletClient): Promise<EthAddress> {
  const { address } = await deployL1Contract(
    client,
    FrozenDepositRefundVerifierAbi,
    FrozenDepositRefundVerifierBytecode,
    [],
    {
      libraries: {
        linkReferences: FrozenDepositRefundVerifierLinkReferences,
        libraryCode: {
          RelationsLib: {
            name: 'RelationsLib',
            contractAbi: FrozenDepositRelationsLibAbi,
            contractBytecode: FrozenDepositRelationsLibBytecode,
          },
        },
      },
    },
  );
  return address;
}
