import { type Address, type Hex, type PublicClient, encodeFunctionData } from 'viem';

import { SIPAFactoryAbi } from './artifacts.js';

/** Creation args that fix a SIPA's deterministic create2 address. The clone commits to `(implementation, intentHash)`
 *  plus the pool/version plumbing; `implementation` is the intent type (deposit, registration, ...). */
export interface SipaDeployArgs {
  implementation: Address;
  /** `keccak256(intentData)` — the single word the clone commits to. */
  intentHash: Hex;
  recoveryAddress: Address;
  rollupVersion: bigint;
  depositPool: Address;
  depositFeeStore: Address;
  resweepable: boolean;
}

export function encodeDeploySIPA(args: SipaDeployArgs): Hex {
  return encodeFunctionData({
    abi: SIPAFactoryAbi,
    functionName: 'deploySIPA',
    args: [
      args.implementation,
      args.intentHash,
      args.recoveryAddress,
      args.rollupVersion,
      args.depositPool,
      args.depositFeeStore,
      args.resweepable,
    ],
  });
}

/** The deposit-intent SIPA implementation the SIPAFactory deployed. Deployment-constant. */
export async function readDepositSIPAImplementation(
  publicClient: PublicClient,
  sipaFactory: Address,
): Promise<Address> {
  return (await publicClient.readContract({
    address: sipaFactory,
    abi: SIPAFactoryAbi,
    functionName: 'depositSIPAImplementation',
  } as any)) as Address;
}

/** The registration-intent SIPA implementation the SIPAFactory deployed. Deployment-constant. */
export async function readRegistrationSIPAImplementation(
  publicClient: PublicClient,
  sipaFactory: Address,
): Promise<Address> {
  return (await publicClient.readContract({
    address: sipaFactory,
    abi: SIPAFactoryAbi,
    functionName: 'registrationSIPAImplementation',
  } as any)) as Address;
}

export async function predictSIPA(
  publicClient: PublicClient,
  sipaFactory: Address,
  implementation: Address,
  intentHash: Hex,
  recoveryAddress: Address,
  rollupVersion: bigint,
  depositPool: Address,
  depositFeeStore: Address,
  resweepable: boolean,
): Promise<Address> {
  return (await publicClient.readContract({
    address: sipaFactory,
    abi: SIPAFactoryAbi,
    functionName: 'predictSIPA',
    args: [implementation, intentHash, recoveryAddress, rollupVersion, depositPool, depositFeeStore, resweepable],
  } as any)) as Address;
}
