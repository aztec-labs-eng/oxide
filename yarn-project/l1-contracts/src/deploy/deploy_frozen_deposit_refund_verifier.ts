import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  FrozenDepositRefundVerifierAbi,
  FrozenDepositRefundVerifierBytecode,
} from '../abis/FrozenDepositRefundVerifier.js';

/**
 * Deploys the auto-generated Honk verifier specialised for the `frozen_deposit_refund` circuit. This is the verifier
 * the portal calls from `refundFrozenDeposit`; pass its address as `frozenDepositRefundVerifier` in the OxidePortal
 * constructor.
 */
export async function deployFrozenDepositRefundVerifier(client: ExtendedViemWalletClient): Promise<EthAddress> {
  const { address } = await deployL1Contract(
    client,
    FrozenDepositRefundVerifierAbi,
    FrozenDepositRefundVerifierBytecode,
    [],
  );
  return address;
}
