import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  UnclaimedDepositEscapeDoorVerifierAbi,
  UnclaimedDepositEscapeDoorVerifierBytecode,
} from '../abis/UnclaimedDepositEscapeDoorVerifier.js';

/**
 * Deploys the auto-generated Honk verifier specialised for the
 * `unclaimed_deposit_escape_door` circuit. This is the verifier the portal calls from
 * `withdrawUnclaimedDeposit`; pass its address as `unclaimedDepositExitVerifier` in the
 * TEEPortal constructor.
 */
export async function deployUnclaimedDepositEscapeDoorVerifier(client: ExtendedViemWalletClient): Promise<EthAddress> {
  const { address } = await deployL1Contract(
    client,
    UnclaimedDepositEscapeDoorVerifierAbi,
    UnclaimedDepositEscapeDoorVerifierBytecode,
  );
  return address;
}
