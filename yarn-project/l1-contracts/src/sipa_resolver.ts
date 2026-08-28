import {
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  decodeAbiParameters,
  encodeFunctionData,
  parseAbi,
  parseAbiParameters,
  toHex,
} from 'viem';
import { namehash, packetToBytes } from 'viem/ens';

import type { K1PointArg } from './account_registry.js';
import { SIPAResolverAbi } from './artifacts.js';

// CCIP resolution targets a Resolver module, not the AccountRegistry. Discover the module with
// `readLatestResolver` or per user via `getUser(...).resolver` (account_registry.ts) — the SDK follows
// the registry.

export function encodeResolve(name: Hex, data: Hex): Hex {
  return encodeFunctionData({ abi: SIPAResolverAbi as any, functionName: 'resolve', args: [name, data] });
}

/** Low-level ENSIP-10 `resolve(name, data)` */
export async function callResolve(
  publicClient: PublicClient,
  sipaResolver: Address,
  name: Hex,
  data: Hex,
): Promise<Hex> {
  return (await publicClient.readContract({
    address: sipaResolver,
    abi: SIPAResolverAbi,
    functionName: 'resolve',
    args: [name, data],
  } as any)) as Hex;
}

/** The standard ENS `addr(node)` getter — the record `resolveName` wraps as the CCIP resolve payload. */
const ADDR_RESOLVER_ABI = parseAbi(['function addr(bytes32 node) view returns (address)']);

/** CCIP-resolve `name` to a SIPA address */
export async function resolveName(publicClient: PublicClient, sipaResolver: Address, name: string): Promise<Address> {
  const data = encodeFunctionData({ abi: ADDR_RESOLVER_ABI, functionName: 'addr', args: [namehash(name)] });
  const resolved = await callResolve(publicClient, sipaResolver, toHex(packetToBytes(name)), data);
  const [address] = decodeAbiParameters(parseAbiParameters('address'), resolved);
  return address;
}

export async function resolveWithProof(
  publicClient: PublicClient,
  sipaResolver: Address,
  response: Hex,
  extraData: Hex,
): Promise<Hex> {
  return (await publicClient.readContract({
    address: sipaResolver,
    abi: SIPAResolverAbi,
    functionName: 'resolveWithProof',
    args: [response, extraData],
  } as any)) as Hex;
}

/// Create or replace the caller's circuit key on a Resolver module — the secp256k1 point `resolveWithProof` binds
/// the proof's resolver key to. Module-local state, so an operator must set it on every module it serves.
export async function updateOperatorPublicKey(
  walletClient: WalletClient,
  publicClient: PublicClient,
  sipaResolver: Address,
  publicKey: K1PointArg,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: sipaResolver,
    abi: SIPAResolverAbi,
    functionName: 'updateOperatorPublicKey',
    args: [publicKey],
  } as any);
  await publicClient.waitForTransactionReceipt({ hash });
}

/// The operator circuit key stored on a Resolver module; `{x: 0, y: 0}` when unset.
export async function readOperatorPublicKey(
  publicClient: PublicClient,
  sipaResolver: Address,
  operator: Address,
): Promise<K1PointArg> {
  const [x, y] = (await publicClient.readContract({
    address: sipaResolver,
    abi: SIPAResolverAbi,
    functionName: 'operatorPublicKeys',
    args: [operator],
  } as any)) as [bigint, bigint];
  return { x, y };
}
