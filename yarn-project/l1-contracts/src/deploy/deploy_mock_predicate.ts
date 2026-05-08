import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { MockPredicateAbi, MockPredicateBytecode } from '../abis/MockPredicate.js';

/**
 * Deploys `MockPredicate(bool succeeds)`. `succeeds` controls whether the predicate accepts every
 * caller (`true`) or rejects every caller (`false`); defaults to `true`.
 */
export async function deployMockPredicate(
  client: ExtendedViemWalletClient,
  succeeds: boolean = true,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, MockPredicateAbi, MockPredicateBytecode, [succeeds]);
  return address;
}
