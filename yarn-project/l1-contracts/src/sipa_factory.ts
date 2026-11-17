import {
  type Address,
  type Hex,
  type PublicClient,
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  getContractAddress,
  numberToHex,
  zeroHash,
} from 'viem';

import { DepositSIPAFactoryAbi, ISIPAFactoryAbi, SIPAAbi, SIPAResolverAbi } from './artifacts.js';

/** The shared factory ABI with the errors that every factory reverts with, so a read names its revert. */
const SIPA_FACTORY_ABI = [...ISIPAFactoryAbi, ...DepositSIPAFactoryAbi.filter(item => item.type === 'error')];

/** The args that a SIPA factory takes: the clone commits to them, and the factory's address and implementation fix
 *  the rest of the SIPA's create2 address. The table gives the portal and the sweep tip for each token that the SIPA
 *  receives. */
export interface SipaCloneArgs {
  /** `keccak256(intentData)` — the single word the clone commits to. */
  intentHash: Hex;
  recoveryCommitment: Hex;
  rollupVersion: bigint;
  resweepable: boolean;
  forwardingTable: Address;
}

/** The clone args plus the implementation of the factory, so the SIPA address can be computed without a call. Each
 *  factory deploys one implementation and never changes it, so a factory address alone fixes the implementation. */
export interface SipaDeployArgs extends SipaCloneArgs {
  implementation: Address;
}

/** `ISIPAFactory.deploySIPA(...)` calldata. The factory deploys a clone of its own implementation. */
export function encodeDeploySIPA(args: SipaCloneArgs): Hex {
  return encodeFunctionData({
    abi: ISIPAFactoryAbi,
    functionName: 'deploySIPA',
    args: [args.intentHash, args.recoveryCommitment, args.rollupVersion, args.resweepable, args.forwardingTable],
  });
}

/** The implementation that the factory deployed in its constructor. Each SIPA of the factory is a clone of it. */
export async function readSIPAImplementation(publicClient: PublicClient, sipaFactory: Address): Promise<Address> {
  return (await publicClient.readContract({
    address: sipaFactory,
    abi: ISIPAFactoryAbi,
    functionName: 'IMPLEMENTATION',
  } as any)) as Address;
}

/** The factory that a SIPA, or a SIPA implementation, is bound to. The factory is the SIPA's type. */
export async function readSIPAFactoryOf(publicClient: PublicClient, sipa: Address): Promise<Address> {
  return (await publicClient.readContract({
    address: sipa,
    abi: SIPAAbi,
    functionName: 'SIPA_FACTORY',
  } as any)) as Address;
}

/** True when the resolver approved `forwardingTable`: it resolves names only to SIPAs on an approved table. The
 *  resolver's owner can approve and revoke a table. */
export async function readApprovedTable(
  publicClient: PublicClient,
  sipaResolver: Address,
  forwardingTable: Address,
): Promise<boolean> {
  return (await publicClient.readContract({
    address: sipaResolver,
    abi: SIPAResolverAbi,
    functionName: 'approvedTable',
    args: [forwardingTable],
  } as any)) as boolean;
}

/** True when `sipa` is a clone that `sipaFactory` deployed, or will deploy, from its implementation. */
export async function readIsSIPA(publicClient: PublicClient, sipaFactory: Address, sipa: Address): Promise<boolean> {
  return (await publicClient.readContract({
    address: sipaFactory,
    abi: ISIPAFactoryAbi,
    functionName: 'isSIPA',
    args: [sipa],
  } as any)) as boolean;
}

/** The address that `sipaFactory` gives the SIPA of `args`, read on chain. */
export async function predictSIPA(
  publicClient: PublicClient,
  sipaFactory: Address,
  args: SipaCloneArgs,
): Promise<Address> {
  return (await publicClient.readContract({
    address: sipaFactory,
    abi: SIPA_FACTORY_ABI,
    functionName: 'predictSIPA',
    args: [args.intentHash, args.recoveryCommitment, args.rollupVersion, args.resweepable, args.forwardingTable],
  } as any)) as Address;
}

/** The SIPA args that `SIPAFactoryBase._args` encodes: `abi.encode(SIPABase.Args)`. */
const SIPA_ARGS = [
  { type: 'bytes32' },
  { type: 'bytes32' },
  { type: 'uint256' },
  { type: 'bool' },
  { type: 'address' },
] as const;

/**
 * The address that `sipaFactory.predictSIPA(args)` returns, computed without a call. `args.implementation` must be the
 * factory's implementation. The factory deploys each SIPA as an OpenZeppelin clone with immutable args and a zero salt,
 * so the address is the create2 address of the clone code. Use it to test many candidate factories against an address.
 * It does not check that the recovery commitment fits the L2 field, which `predictSIPA` requires.
 */
export function computeSIPAAddress(sipaFactory: Address, args: SipaDeployArgs): Address {
  const encoded = encodeAbiParameters(SIPA_ARGS, [
    args.intentHash,
    args.recoveryCommitment,
    args.rollupVersion,
    args.resweepable,
    args.forwardingTable,
  ]);
  const argsLength = (encoded.length - 2) / 2;
  const bytecode = concatHex([
    '0x61',
    numberToHex(argsLength + 0x2d, { size: 2 }),
    '0x3d81600a3d39f3363d3d373d3d3d363d73',
    args.implementation,
    '0x5af43d82803e903d91602b57fd5bf3',
    encoded,
  ]);
  return getContractAddress({ opcode: 'CREATE2', from: sipaFactory, salt: zeroHash, bytecode });
}
