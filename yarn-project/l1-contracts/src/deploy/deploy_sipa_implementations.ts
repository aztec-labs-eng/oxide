import type { Address, PublicClient, WalletClient } from 'viem';

import {
  DepositSIPAAbi,
  DepositSIPABytecode,
  RegistrationSIPAAbi,
  RegistrationSIPABytecode,
  SIPAFactoryAbi,
} from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

/** One rollup version's intent implementations, as deployed and blessed. */
export interface SIPAImplementations {
  depositSIPAImplementation: Address;
  registrationSIPAImplementation: Address;
}

/** The deposit-intent implementation for one rollup version. `pool` is that version's Pool; both addresses become
 *  implementation immutables, so every clone settles through them and no caller names either. */
export function deployDepositSIPA(
  walletClient: WalletClient,
  publicClient: PublicClient,
  pool: Address,
  feeStore: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, DepositSIPAAbi, DepositSIPABytecode, [pool, feeStore]);
}

/** The registration-intent implementation for one rollup version; the deposit one's sibling over the same pair. */
export function deployRegistrationSIPA(
  walletClient: WalletClient,
  publicClient: PublicClient,
  pool: Address,
  feeStore: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, RegistrationSIPAAbi, RegistrationSIPABytecode, [pool, feeStore]);
}

/**
 * Add one implementation to the factory's blessed set, and point new resolutions of its rollup version at it.
 *
 * Add-only, so this never takes an earlier version's implementation out of the set and never strands a SIPA already
 * funded against one. `walletClient` must sign as the factory's owner. The version key is not passed: the factory
 * reads it off the implementation's own pinned pool.
 */
export async function blessSIPAImplementation(
  walletClient: WalletClient,
  publicClient: PublicClient,
  sipaFactory: Address,
  implementation: Address,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: sipaFactory,
    abi: SIPAFactoryAbi,
    functionName: 'bless',
    args: [implementation],
  } as never);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`SIPAFactory.bless(${implementation}) reverted in tx ${hash}`);
  }
}

/**
 * Deploy both intent implementations serving one rollup version and bless them on the permanent factory.
 *
 * Each pins that version's deposit pool and the deployment's fee store, which is what makes the pair version-scoped
 * while the factory stays environment-level: the factory constructs neither, so it can predate both.
 */
export async function deploySIPAImplementations(
  walletClient: WalletClient,
  publicClient: PublicClient,
  args: { sipaFactory: Address; depositPool: Address; depositFeeStore: Address },
): Promise<SIPAImplementations> {
  const depositSIPAImplementation = await deployDepositSIPA(
    walletClient,
    publicClient,
    args.depositPool,
    args.depositFeeStore,
  );
  const registrationSIPAImplementation = await deployRegistrationSIPA(
    walletClient,
    publicClient,
    args.depositPool,
    args.depositFeeStore,
  );

  for (const implementation of [depositSIPAImplementation, registrationSIPAImplementation]) {
    await blessSIPAImplementation(walletClient, publicClient, args.sipaFactory, implementation);
  }

  return { depositSIPAImplementation, registrationSIPAImplementation };
}
