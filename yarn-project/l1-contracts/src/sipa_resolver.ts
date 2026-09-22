import {
  type Address,
  type Hex,
  type PublicClient,
  concat,
  decodeAbiParameters,
  decodeErrorResult,
  encodeAbiParameters,
  encodeFunctionData,
  parseAbi,
  parseAbiParameters,
  toHex,
} from 'viem';
import { namehash, packetToBytes } from 'viem/ens';
import { offchainLookupAbiItem } from 'viem/utils';

import { SIPAResolverAbi } from './artifacts.js';

// CCIP resolution targets a Resolver module. Discover the module with `readResolver` (name_registry.ts).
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

/** One decoded EIP-3668 `OffchainLookup` revert: the gateway request plus the callback that verifies its answer. */
export interface OffchainLookup {
  sender: Address;
  urls: readonly string[];
  callData: Hex;
  callbackFunction: Hex;
  extraData: Hex;
}

/** Decode an `OffchainLookup(address,string[],bytes,bytes4,bytes)` revert (EIP-3668) from raw revert data. */
export function decodeOffchainLookup(revertData: Hex): OffchainLookup {
  const { args } = decodeErrorResult({ abi: [offchainLookupAbiItem], data: revertData });
  const [sender, urls, callData, callbackFunction, extraData] = args as [Address, readonly string[], Hex, Hex, Hex];
  return { sender, urls, callData, callbackFunction, extraData };
}

/** The EIP-3668 callback calldata: `callbackFunction ++ abi.encode(response, extraData)`, eth_called at `sender`. */
export function encodeCcipCallback(lookup: OffchainLookup, response: Hex): Hex {
  return concat([
    lookup.callbackFunction,
    encodeAbiParameters(parseAbiParameters('bytes, bytes'), [response, lookup.extraData]),
  ]);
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
