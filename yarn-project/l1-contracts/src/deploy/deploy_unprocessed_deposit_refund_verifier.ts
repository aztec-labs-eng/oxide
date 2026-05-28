import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  UnprocessedDepositRefundVerifierAbi,
  UnprocessedDepositRefundVerifierBytecode,
} from '../abis/UnprocessedDepositRefundVerifier.js';

export async function deployUnprocessedDepositRefundVerifier(client: ExtendedViemWalletClient): Promise<EthAddress> {
  const { address } = await deployL1Contract(
    client,
    UnprocessedDepositRefundVerifierAbi,
    UnprocessedDepositRefundVerifierBytecode,
  );
  return address;
}
