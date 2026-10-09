import type { Address, PublicClient, WalletClient } from 'viem';

import {
  DepositSIPAAbi,
  DepositSIPABytecode,
  RegistrationSIPAAbi,
  RegistrationSIPABytecode,
  SIPAFactoryAbi,
  UpdateMetadataSIPAAbi,
  UpdateMetadataSIPABytecode,
} from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

/**
 * Default tip for a USD-stablecoin forwarding-table row, in 18-decimal units (0.25). Registration still pins
 * `REGISTRATION_SWEEP_FEE` on the portal-bound implementation. Metadata-update and deposit tips come from the table.
 */
export const DEPOSIT_SWEEP_FEE = 250_000_000_000_000_000n;
export const REGISTRATION_SWEEP_FEE = 500_000_000_000_000_000n;
export const METADATA_UPDATE_SWEEP_FEE = 500_000_000_000_000_000n;

/** One rollup version's intent implementations, as deployed and blessed. */
export interface SIPAImplementations {
  depositSIPAImplementation: Address;
  registrationSIPAImplementation: Address;
  updateMetadataSIPAImplementation: Address;
}

/** The deposit-intent implementation. It is table-based: the clone reads the portal and the tip from the table. */
export function deployDepositSIPA(walletClient: WalletClient, publicClient: PublicClient): Promise<Address> {
  return deployContract(walletClient, publicClient, DepositSIPAAbi, DepositSIPABytecode, []);
}

/** The registration-intent implementation for one rollup version; the deposit one's sibling over the same portal, on
 *  its own fee. It also pins the environment's NameRegistry, which it reads the registration controller off at sweep
 *  time. */
export function deployRegistrationSIPA(
  walletClient: WalletClient,
  publicClient: PublicClient,
  portal: Address,
  nameRegistry: Address,
  fee: bigint = REGISTRATION_SWEEP_FEE,
): Promise<Address> {
  return deployContract(walletClient, publicClient, RegistrationSIPAAbi, RegistrationSIPABytecode, [
    portal,
    nameRegistry,
    fee,
  ]);
}

/**
 * Add one implementation to the factory's blessed set, and point new resolutions against its `(portal, intent)` pair
 * at it.
 *
 * Add-only, so this never takes an earlier version's implementation out of the set and never strands a SIPA already
 * funded against one. `walletClient` must sign as the factory's owner. Neither key is passed: the factory reads the
 * portal and the intent off the implementation itself.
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

/** Deploy the account-update adapter. It is table-based and pins only the name registry. */
export function deployUpdateMetadataSIPA(
  walletClient: WalletClient,
  publicClient: PublicClient,
  nameRegistry: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, UpdateMetadataSIPAAbi, UpdateMetadataSIPABytecode, [nameRegistry]);
}

/** Deploy and bless all three intent implementations on a factory that supports metadata updates. */
export async function deploySIPAImplementations(
  walletClient: WalletClient,
  publicClient: PublicClient,
  args: {
    sipaFactory: Address;
    portal: Address;
    nameRegistry: Address;
    depositFee?: bigint;
    registrationFee?: bigint;
    metadataUpdateFee?: bigint;
  },
): Promise<SIPAImplementations> {
  const depositSIPAImplementation = await deployDepositSIPA(walletClient, publicClient);
  const registrationSIPAImplementation = await deployRegistrationSIPA(
    walletClient,
    publicClient,
    args.portal,
    args.nameRegistry,
    args.registrationFee ?? REGISTRATION_SWEEP_FEE,
  );

  const updateMetadataSIPAImplementation = await deployUpdateMetadataSIPA(
    walletClient,
    publicClient,
    args.nameRegistry,
  );
  for (const implementation of [
    depositSIPAImplementation,
    registrationSIPAImplementation,
    updateMetadataSIPAImplementation,
  ]) {
    await blessSIPAImplementation(walletClient, publicClient, args.sipaFactory, implementation);
  }

  return { depositSIPAImplementation, registrationSIPAImplementation, updateMetadataSIPAImplementation };
}
