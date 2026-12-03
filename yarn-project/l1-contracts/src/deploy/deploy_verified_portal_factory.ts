import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';

import { VerifiedPortalFactoryAbi, VerifiedPortalFactoryBytecode } from '../artifacts.js';
import { VerifiedPortalFactoryContract } from '../verified_portal_factory.js';
import type { DeployPortalFactoryArgs } from './deploy_portal_factory.js';

/** Deploys a `VerifiedPortalFactory`. Its constructor takes the arguments of the `PortalFactory` constructor. */
export async function deployVerifiedPortalFactory(
  client: ExtendedViemWalletClient,
  args: DeployPortalFactoryArgs,
): Promise<VerifiedPortalFactoryContract> {
  const { address } = await deployL1Contract(client, VerifiedPortalFactoryAbi, VerifiedPortalFactoryBytecode, [
    args.owner.toString(),
    args.teeRegistry.toString(),
    args.registry.toString(),
    args.rollupVersion,
    {
      frozenNotes: args.verifiers.frozenNotes.toString(),
      frozenDeposits: args.verifiers.frozenDeposits.toString(),
      unprocessedDeposit: args.verifiers.unprocessedDeposit.toString(),
    },
  ]);
  return new VerifiedPortalFactoryContract(client, address);
}
