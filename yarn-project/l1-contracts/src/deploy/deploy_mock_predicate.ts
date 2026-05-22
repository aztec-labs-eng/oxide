import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { MockPredicateAbi, MockPredicateBytecode } from '../abis/MockPredicate.js';
import { recordContract } from '../verify/recorder.js';
import type { DeploymentRecorder } from '../verify/types.js';

/**
 * Deploys `MockPredicate(bool succeeds)`. `succeeds` controls whether the predicate accepts every
 * caller (`true`) or rejects every caller (`false`); defaults to `true`.
 */
export async function deployMockPredicate(
  client: ExtendedViemWalletClient,
  succeeds: boolean = true,
  record?: DeploymentRecorder,
): Promise<EthAddress> {
  const constructorArgs = [succeeds];
  const { address } = await deployL1Contract(client, MockPredicateAbi, MockPredicateBytecode, constructorArgs);
  recordContract(record, {
    name: 'MockPredicate',
    fqn: 'src/oxide/mocks/MockPredicate.sol:MockPredicate',
    address,
    abi: MockPredicateAbi,
    args: constructorArgs,
  });
  return address;
}
