import { RegistryAbi } from '@aztec-foundation/l1-artifacts/RegistryAbi';
import { RegistryContract } from '@aztec-labs/ethereum/contracts';
import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { MockRollupAbi, MockRollupBytecode } from '@oxide/l1-contracts/artifacts.js';

import { createWalletClient, http } from 'viem';

import { getL1RpcUrl } from '../l1/l1.js';
import type { RollupSetup } from './rollup_setup.js';

/** Adds `rollup` to the setup's Aztec registry as its governance, which makes `rollup` canonical. */
export async function addRollupAsGovernance(setup: RollupSetup, rollup: EthAddress): Promise<void> {
  const { l1Client, l1ContractAddresses } = setup.context.deployL1ContractsValues;
  const registry = new RegistryContract(l1Client, l1ContractAddresses.registryAddress);
  const governance = (await registry.getOwner()).toString();
  const { cheatCodes } = setup.context;
  await cheatCodes.eth.startImpersonating(governance);
  await cheatCodes.eth.setBalance(governance, 10n ** 18n);
  const governanceClient = createWalletClient({
    account: governance,
    chain: l1Client.chain,
    transport: http(getL1RpcUrl(setup)),
  });
  const hash = await governanceClient.writeContract({
    address: registry.address.toString(),
    abi: RegistryAbi,
    functionName: 'addRollup',
    args: [rollup.toString()],
  });
  await l1Client.waitForTransactionReceipt({ hash });
  await cheatCodes.eth.stopImpersonating(governance);
}

/**
 * Makes the setup's rollup non-canonical: the Aztec registry's governance adds a stand-in rollup. Does nothing if the
 * rollup is already non-canonical.
 */
export async function makeRollupNonCanonical(setup: RollupSetup): Promise<void> {
  const { l1Client, l1ContractAddresses } = setup.context.deployL1ContractsValues;
  const registry = new RegistryContract(l1Client, l1ContractAddresses.registryAddress);
  if (!(await registry.getCanonicalAddress()).equals(EthAddress.fromString(setup.rollup.address))) {
    return;
  }
  const { address: standIn } = await deployL1Contract(l1Client, MockRollupAbi, MockRollupBytecode, []);
  await addRollupAsGovernance(setup, standIn);
}
