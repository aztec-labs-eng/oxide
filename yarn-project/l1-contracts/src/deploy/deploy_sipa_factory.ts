import type { Address, PublicClient, WalletClient } from 'viem';

import {
  AddPasskeySIPAFactoryAbi,
  AddPasskeySIPAFactoryBytecode,
  DepositSIPAFactoryAbi,
  DepositSIPAFactoryBytecode,
  RegistrationSIPAFactoryAbi,
  RegistrationSIPAFactoryBytecode,
} from '../artifacts.js';
import { readSIPAImplementation } from '../sipa_factory.js';
import { deployContract } from './deploy_contract.js';

/** The factory of each SIPA type. The factory address is the SIPA's type and version. */
export interface SIPAFactories {
  depositSIPAFactory: Address;
  registrationSIPAFactory: Address;
  addPasskeySIPAFactory: Address;
}

/** The factories of `sipaFactories`, in the order deposit, registration, add-passkey. */
export function sipaFactoryList(sipaFactories: SIPAFactories): Address[] {
  return [sipaFactories.depositSIPAFactory, sipaFactories.registrationSIPAFactory, sipaFactories.addPasskeySIPAFactory];
}

/** The deposit SIPA factory. It deploys its implementation in its constructor, has no owner, and pins
 *  `forwardingTable`. */
export function deployDepositSIPAFactory(
  walletClient: WalletClient,
  publicClient: PublicClient,
  forwardingTable: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, DepositSIPAFactoryAbi, DepositSIPAFactoryBytecode, [
    forwardingTable,
  ]);
}

/** The registration SIPA factory. Its implementation registers an account of `accountFactory`, reads the registration
 *  controller from `nameRegistry`, and notifies L2 through `namePortal`. */
export function deployRegistrationSIPAFactory(
  walletClient: WalletClient,
  publicClient: PublicClient,
  args: { accountFactory: Address; nameRegistry: Address; namePortal: Address; forwardingTable: Address },
): Promise<Address> {
  return deployContract(walletClient, publicClient, RegistrationSIPAFactoryAbi, RegistrationSIPAFactoryBytecode, [
    args.accountFactory,
    args.nameRegistry,
    args.namePortal,
    args.forwardingTable,
  ]);
}

/** The add-passkey SIPA factory. Its implementation adds a passkey to an account of `accountFactory`. */
export function deployAddPasskeySIPAFactory(
  walletClient: WalletClient,
  publicClient: PublicClient,
  args: { accountFactory: Address; nameRegistry: Address; namePortal: Address; forwardingTable: Address },
): Promise<Address> {
  return deployContract(walletClient, publicClient, AddPasskeySIPAFactoryAbi, AddPasskeySIPAFactoryBytecode, [
    args.accountFactory,
    args.nameRegistry,
    args.namePortal,
    args.forwardingTable,
  ]);
}

/** The implementation of the deposit and the registration factory. */
export interface SIPAImplementations {
  depositSIPAImplementation: Address;
  registrationSIPAImplementation: Address;
}

/** Read the implementation that each of the deposit and the registration factory deployed. */
export async function readSIPAImplementations(
  publicClient: PublicClient,
  sipaFactories: Pick<SIPAFactories, 'depositSIPAFactory' | 'registrationSIPAFactory'>,
): Promise<SIPAImplementations> {
  const [depositSIPAImplementation, registrationSIPAImplementation] = await Promise.all([
    readSIPAImplementation(publicClient, sipaFactories.depositSIPAFactory),
    readSIPAImplementation(publicClient, sipaFactories.registrationSIPAFactory),
  ]);
  return { depositSIPAImplementation, registrationSIPAImplementation };
}
