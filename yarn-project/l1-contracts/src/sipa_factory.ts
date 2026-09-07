import { type Address, type Hex, type PublicClient, encodeFunctionData } from 'viem';

import { SIPAFactoryAbi } from './artifacts.js';

/** Creation args that fix a SIPA's deterministic create2 address. The clone commits to `(implementation, intentHash)`
 *  plus the recovery address, the rollup version, and the single-sweep flag; `implementation` is the intent type
 *  (deposit, registration, ...). The deposit pool is deliberately absent: it is an immutable of the implementation,
 *  so it follows from the implementation the address already commits to. */
export interface SipaDeployArgs {
  implementation: Address;
  /** `keccak256(intentData)` — the single word the clone commits to. */
  intentHash: Hex;
  recoveryAddress: Address;
  rollupVersion: bigint;
  resweepable: boolean;
}

/** `SIPABase.Intent` — the family an implementation declares and the factory records against it. */
export enum SipaIntent {
  None = 0,
  Deposit = 1,
  Registration = 2,
}

export function encodeDeploySIPA(args: SipaDeployArgs): Hex {
  return encodeFunctionData({
    abi: SIPAFactoryAbi,
    functionName: 'deploySIPA',
    args: [args.implementation, args.intentHash, args.recoveryAddress, args.rollupVersion, args.resweepable],
  });
}

/** The deposit-intent implementation new resolutions against `depositPool` predict against. Zero where that pool has
 *  no implementation yet — a client must not fall back to another pool's. Written once per pool, so a caller may
 *  memoize the answer for as long as the pool lives. */
export async function readDepositSIPAImplementation(
  publicClient: PublicClient,
  sipaFactory: Address,
  depositPool: Address,
): Promise<Address> {
  return (await publicClient.readContract({
    address: sipaFactory,
    abi: SIPAFactoryAbi,
    functionName: 'depositImplementationFor',
    args: [depositPool],
  } as any)) as Address;
}

/** The registration-intent implementation serving `depositPool`. Zero where that pool has none. */
export async function readRegistrationSIPAImplementation(
  publicClient: PublicClient,
  sipaFactory: Address,
  depositPool: Address,
): Promise<Address> {
  return (await publicClient.readContract({
    address: sipaFactory,
    abi: SIPAFactoryAbi,
    functionName: 'registrationImplementationFor',
    args: [depositPool],
  } as any)) as Address;
}

/** The family `implementation` is blessed as, or {@link SipaIntent.None} when it is not blessed at all. Blessing is
 *  add-only, so this stays true for every pool's implementations once recorded. */
export async function readBlessedIntent(
  publicClient: PublicClient,
  sipaFactory: Address,
  implementation: Address,
): Promise<SipaIntent> {
  const intent = (await publicClient.readContract({
    address: sipaFactory,
    abi: SIPAFactoryAbi,
    functionName: 'intentOf',
    args: [implementation],
  } as any)) as number;
  return intent as SipaIntent;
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
