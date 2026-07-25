import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  UnprocessedDepositRefundVerifierAbi,
  UnprocessedDepositRefundVerifierBytecode,
  UnprocessedDepositRefundVerifierLinkReferences,
} from '../abis/UnprocessedDepositRefundVerifier.js';
import {
  UnprocessedDepositRelationsLibAbi,
  UnprocessedDepositRelationsLibBytecode,
} from '../abis/UnprocessedDepositRelationsLib.js';

/// Deploys the Honk verifier for the `unprocessed_deposit_refund` circuit, plus the `RelationsLib` it links against.
export async function deployUnprocessedDepositRefundVerifier(client: ExtendedViemWalletClient): Promise<EthAddress> {
  const { address } = await deployL1Contract(
    client,
    UnprocessedDepositRefundVerifierAbi,
    UnprocessedDepositRefundVerifierBytecode,
    [],
    {
      libraries: {
        linkReferences: UnprocessedDepositRefundVerifierLinkReferences,
        libraryCode: {
          RelationsLib: {
            name: 'RelationsLib',
            contractAbi: UnprocessedDepositRelationsLibAbi,
            contractBytecode: UnprocessedDepositRelationsLibBytecode,
          },
        },
      },
    },
  );
  return address;
}
