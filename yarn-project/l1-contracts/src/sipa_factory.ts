import { type Address, type Hex, type PublicClient, encodeFunctionData } from 'viem';

import { SIPAFactoryAbi } from './artifacts.js';

/** Creation args that fix a SIPA's deterministic create2 address. The clone commits to `(implementation, intentHash)`
 *  plus the recovery commitment, the rollup version, the single-sweep flag and the forwarding table; `implementation`
 *  is the intent type (deposit, registration, ...). The table gives the portal and the sweep tip for each token that
 *  the SIPA receives. */
export interface SipaDeployArgs {
  implementation: Address;
  /** `keccak256(intentData)` — the single word the clone commits to. */
  intentHash: Hex;
  recoveryCommitment: Hex;
  rollupVersion: bigint;
  resweepable: boolean;
  forwardingTable: Address;
}

/** `SIPABase.Intent` — the family an implementation declares and the factory records against it. */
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
      args.intentHash,
      args.recoveryCommitment,
      args.rollupVersion,
      args.resweepable,
      args.forwardingTable,
    ],
  });
}

/** The implementation that new SIPAs on `forwardingTable` use for `intent`. Zero where the table has none blessed for
 *  that intent — a client must not fall back to another table's or another intent's. The factory writes each
 *  `(table, intent)` pointer once, so a caller may memoize the answer for as long as the table lives. */
export async function readSIPAImplementation(
  publicClient: PublicClient,
  sipaFactory: Address,
  forwardingTable: Address,
  intent: SipaIntent,
): Promise<Address> {
  return (await publicClient.readContract({
    address: sipaFactory,
    abi: SIPAFactoryAbi,
    functionName: 'implementationFor',
    args: [forwardingTable, intent],
  } as any)) as Address;
}

/** The family `implementation` is blessed as, or {@link SipaIntent.None} when it is not blessed at all. Blessing is
 *  add-only, so this stays true for every table's implementations once recorded. */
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
  recoveryCommitment: Hex,
  rollupVersion: bigint,
  resweepable: boolean,
  forwardingTable: Address,
): Promise<Address> {
  return (await publicClient.readContract({
    address: sipaFactory,
    abi: SIPAFactoryAbi,
    functionName: 'predictSIPA',
    args: [implementation, intentHash, recoveryCommitment, rollupVersion, resweepable, forwardingTable],
  } as any)) as Address;
}
