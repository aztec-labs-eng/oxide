import {
  type Address,
  type Hex,
  type PublicClient,
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  getCreate2Address,
  pad,
  size,
  toHex,
} from 'viem';

import { SIPAFactoryAbi } from './artifacts.js';

/** Creation args that fix a SIPA's deterministic create2 address. The clone commits to `(implementation, intentHash)`
 *  plus the recovery commitment, the rollup version, and the single-sweep flag; `implementation` is the intent type
 *  (deposit, registration, ...). The deposit pool is deliberately absent: it is an immutable of the implementation,
 *  so it follows from the implementation the address already commits to. */
export interface SipaDeployArgs {
  implementation: Address;
  /** `keccak256(intentData)` — the single word the clone commits to. */
  intentHash: Hex;
  recoveryCommitment: Hex;
  rollupVersion: bigint;
  resweepable: boolean;
}

/** `SIPABase.Intent` — the family an implementation declares and the factory records against it. */
export enum SipaIntent {
  None = 0,
  Deposit = 1,
  Registration = 2,
  DepositV2 = 3,
}

export function encodeDeploySIPA(args: SipaDeployArgs): Hex {
  return encodeFunctionData({
    abi: SIPAFactoryAbi,
    functionName: 'deploySIPA',
    args: [args.implementation, args.intentHash, args.recoveryCommitment, args.rollupVersion, args.resweepable],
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

/** {@link predictSIPA} computed off-chain: the CREATE2 address of the factory's ERC-1167 clone of
 *  `implementation` with `abi.encode(SIPABase.Args)` as immutable args and salt zero. */
export function predictSIPALocally(sipaFactory: Address, args: SipaDeployArgs): Address {
  const immutableArgs = encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'bool' }],
    [args.intentHash, args.recoveryCommitment, args.rollupVersion, args.resweepable],
  );
  // Byte-for-byte port of OZ `Clones.sol::_cloneCodeWithImmutableArgs` (the init code the factory clones
  // with): 0x61 ++ uint16(args.length + 0x2d) ++ 3d81600a3d39f3363d3d373d3d3d363d73 ++ implementation ++
  // 5af43d82803e903d91602b57fd5bf3 ++ args.
  const initCode = concatHex([
    '0x61',
    pad(toHex(size(immutableArgs) + 0x2d), { size: 2 }),
    '0x3d81600a3d39f3363d3d373d3d3d363d73',
    args.implementation,
    '0x5af43d82803e903d91602b57fd5bf3',
    immutableArgs,
  ]);
  return getCreate2Address({ from: sipaFactory, salt: pad('0x', { size: 32 }), bytecode: initCode });
}

export async function predictSIPA(
  publicClient: PublicClient,
  sipaFactory: Address,
  implementation: Address,
  intentHash: Hex,
  recoveryCommitment: Hex,
  rollupVersion: bigint,
  resweepable: boolean,
): Promise<Address> {
  return (await publicClient.readContract({
    address: sipaFactory,
    abi: SIPAFactoryAbi,
    functionName: 'predictSIPA',
    args: [implementation, intentHash, recoveryCommitment, rollupVersion, resweepable],
  } as any)) as Address;
}
