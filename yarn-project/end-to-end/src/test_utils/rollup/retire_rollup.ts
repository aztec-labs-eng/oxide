import { RegistryAbi } from '@aztec-foundation/l1-artifacts/RegistryAbi';
import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';

import { MockRollupAbi, MockRollupBytecode } from '@oxide/l1-contracts/artifacts.js';

import { type Address, createWalletClient, http } from 'viem';

import { getL1RpcUrl } from '../l1/l1.js';
import type { RollupSetup } from './rollup_setup.js';

/**
 * Makes the setup's rollup non-canonical, as a rollup upgrade does, so that anyone can freeze its portals. Governance
 * adds a stand-in rollup to the Aztec registry. A rollup that is already non-canonical is left as it is.
 */
export async function retireRollup(setup: RollupSetup): Promise<void> {
  const { l1Client, l1ContractAddresses } = setup.context.deployL1ContractsValues;
  const registry = l1ContractAddresses.registryAddress.toString() as Address;
  const canonical = await l1Client.readContract({
    address: registry,
    abi: RegistryAbi,
    functionName: 'getCanonicalRollup',
  });
  if (canonical.toLowerCase() !== setup.rollup.address.toLowerCase()) {
    return;
  }
  const { address: standIn } = await deployL1Contract(l1Client, MockRollupAbi, MockRollupBytecode, []);
  const governance = await l1Client.readContract({ address: registry, abi: RegistryAbi, functionName: 'owner' });
  const { cheatCodes } = setup.context;
  await cheatCodes.eth.startImpersonating(governance);
  await cheatCodes.eth.setBalance(governance, 10n ** 18n);
  const hash = await createWalletClient({
    account: governance,
    chain: l1Client.chain,
    transport: http(getL1RpcUrl(setup)),
  }).writeContract({ address: registry, abi: RegistryAbi, functionName: 'addRollup', args: [standIn.toString()] });
  await l1Client.waitForTransactionReceipt({ hash });
  await cheatCodes.eth.stopImpersonating(governance);
}
