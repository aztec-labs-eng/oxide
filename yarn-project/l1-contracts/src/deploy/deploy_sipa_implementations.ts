import type { Address, PublicClient, WalletClient } from 'viem';

import {
  DepositSIPAAbi,
  DepositSIPABytecode,
  RegistrationSIPAAbi,
  RegistrationSIPABytecode,
  SIPAFactoryAbi,
} from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

export interface SIPAImplementations {
  depositSIPAImplementation: Address;
  registrationSIPAImplementation: Address;
}

/**
 * Deploy the intent implementations serving `rollupVersion` and bless them on the permanent factory.
 *
 * The implementations carry the version's deposit pool and the deployment's fee store as immutables, so every clone
 * of them settles there and no SIPA names either address. Blessing is add-only, so an earlier version's
 * implementations stay authenticated and a SIPA funded against one is still sweepable after the roll.
 *
 * `walletClient` must sign as the factory's owner.
 */
export async function deploySIPAImplementations(
  walletClient: WalletClient,
  publicClient: PublicClient,
  args: { sipaFactory: Address; depositPool: Address; depositFeeStore: Address; rollupVersion: bigint },
): Promise<SIPAImplementations> {
  const ctorArgs = [args.depositPool, args.depositFeeStore] as const;
  const depositSIPAImplementation = await deployContract(
    walletClient,
    publicClient,
    DepositSIPAAbi,
    DepositSIPABytecode,
    ctorArgs,
  );
  const registrationSIPAImplementation = await deployContract(
    walletClient,
    publicClient,
    RegistrationSIPAAbi,
    RegistrationSIPABytecode,
    ctorArgs,
  );

  const hash = await walletClient.writeContract({
    address: args.sipaFactory,
    abi: SIPAFactoryAbi,
    functionName: 'blessImplementations',
    args: [args.rollupVersion, depositSIPAImplementation, registrationSIPAImplementation],
  } as never);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`SIPAFactory.blessImplementations tx ${hash} reverted in block ${receipt.blockNumber}`);
  }

  return { depositSIPAImplementation, registrationSIPAImplementation };
}
