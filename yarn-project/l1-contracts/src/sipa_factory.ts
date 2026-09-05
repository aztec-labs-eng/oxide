import { type Address, type Hex, type PublicClient, encodeFunctionData } from 'viem';

import { SIPAFactoryAbi } from './artifacts.js';

/** Creation args that fix a SIPA's deterministic create2 address. The clone commits to `(implementation, intentHash)`
 *  plus the recovery address, the rollup version, and the single-sweep flag; `implementation` is the intent type
 *  (deposit, registration, ...). The deposit pool and fee store are deliberately absent: they are deployment
 *  constants the SIPA reads from the name registry, so no address here is anyone's to choose. */
export interface SipaDeployArgs {
  implementation: Address;
  /** `keccak256(intentData)` — the single word the clone commits to. */
  intentHash: Hex;
  recoveryAddress: Address;
  rollupVersion: bigint;
  resweepable: boolean;
}

export function encodeDeploySIPA(args: SipaDeployArgs): Hex {
  return encodeFunctionData({
    abi: SIPAFactoryAbi,
    functionName: 'deploySIPA',
    args: [args.implementation, args.intentHash, args.recoveryAddress, args.rollupVersion, args.resweepable],
  });
}

/** The deposit-intent implementation a resolution of `rollupVersion` derives against. */
export async function readDepositSIPAImplementation(
  publicClient: PublicClient,
  sipaFactory: Address,
  rollupVersion: bigint,
): Promise<Address> {
  return (await publicClient.readContract({
    address: sipaFactory,
    abi: SIPAFactoryAbi,
    functionName: 'depositImplementationFor',
    args: [rollupVersion],
  } as any)) as Address;
}

/** The registration-intent implementation serving `rollupVersion`. */
export async function readRegistrationSIPAImplementation(
  publicClient: PublicClient,
  sipaFactory: Address,
  rollupVersion: bigint,
): Promise<Address> {
  return (await publicClient.readContract({
    address: sipaFactory,
    abi: SIPAFactoryAbi,
    functionName: 'registrationImplementationFor',
    args: [rollupVersion],
  } as any)) as Address;
}

export async function predictSIPA(
  publicClient: PublicClient,
  sipaFactory: Address,
  implementation: Address,
  intentHash: Hex,
  recoveryAddress: Address,
  rollupVersion: bigint,
  resweepable: boolean,
): Promise<Address> {
  return (await publicClient.readContract({
    address: sipaFactory,
    abi: SIPAFactoryAbi,
    functionName: 'predictSIPA',
    args: [implementation, intentHash, recoveryAddress, rollupVersion, resweepable],
  } as any)) as Address;
}
