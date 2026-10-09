import { type Address, type Hex, type PublicClient, encodeFunctionData, zeroAddress } from 'viem';

import { SIPAFactoryAbi } from './artifacts.js';

/** Creation args that fix a SIPA's deterministic create2 address. The clone commits to
 *  `(implementation, table, intentHash)` plus the recovery commitment, the rollup version, and the single-sweep
 *  flag. `implementation` is the intent type. Table-based intents (deposit, metadata update) pass the forwarding
 *  table; portal-bound intents (registration) pass `address(0)` and encode the four-field args. */
export interface SipaDeployArgs {
  implementation: Address;
  /** Forwarding table the clone commits to. `address(0)` for a portal-bound implementation. */
  table: Address;
  /** `keccak256(intentData)` — the single word the clone commits to. */
  intentHash: Hex;
  recoveryCommitment: Hex;
  rollupVersion: bigint;
  resweepable: boolean;
}

/** The zero table address the factory encodes as the four-field portal-bound args. */
export const PORTAL_BOUND_SIPA_TABLE = zeroAddress;

/** `SIPACore.Intent` — the family an implementation declares and the factory records against it. */
export enum SipaIntent {
  None = 0,
  Deposit = 1,
  Registration = 2,
  UpdateMetadata = 3,
}

export function encodeDeploySIPA(args: SipaDeployArgs): Hex {
  return encodeFunctionData({
    abi: SIPAFactoryAbi,
    functionName: 'deploySIPA',
    args: [
      args.implementation,
      args.table,
      args.intentHash,
      args.recoveryCommitment,
      args.rollupVersion,
      args.resweepable,
    ],
  });
}

/** The implementation new resolutions against `portal` predict against for `intent`. Zero where that portal has
 *  none blessed for that intent — a client must not fall back to another portal's or another intent's. The factory
 *  writes each `(portal, intent)` pointer once, so a caller may memoize the answer for as long as the portal lives. */
export async function readSIPAImplementation(
  publicClient: PublicClient,
  sipaFactory: Address,
  portal: Address,
  intent: SipaIntent,
): Promise<Address> {
  return (await publicClient.readContract({
    address: sipaFactory,
    abi: SIPAFactoryAbi,
    functionName: 'implementationFor',
    args: [portal, intent],
  } as any)) as Address;
}

/** The implementation new table-based resolutions predict against for `intent`. Zero where that intent has none
 *  blessed. The factory writes each table-intent pointer once. */
export async function readTableSIPAImplementation(
  publicClient: PublicClient,
  sipaFactory: Address,
  intent: SipaIntent,
): Promise<Address> {
  return (await publicClient.readContract({
    address: sipaFactory,
    abi: SIPAFactoryAbi,
    functionName: 'tableImplementationFor',
    args: [intent],
  } as any)) as Address;
}

/** The family `implementation` is blessed as, or {@link SipaIntent.None} when it is not blessed at all. Blessing is
 *  add-only, so this stays true for every portal's implementations once recorded. */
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
  table: Address,
  intentHash: Hex,
  recoveryCommitment: Hex,
  rollupVersion: bigint,
  resweepable: boolean,
): Promise<Address> {
  return (await publicClient.readContract({
    address: sipaFactory,
    abi: SIPAFactoryAbi,
    functionName: 'predictSIPA',
    args: [implementation, table, intentHash, recoveryCommitment, rollupVersion, resweepable],
  } as any)) as Address;
}
