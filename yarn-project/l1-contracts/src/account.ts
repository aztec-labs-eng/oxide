import {
  type Address,
  type Hex,
  type PrivateKeyAccount,
  type PublicClient,
  type WalletClient,
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  getCreate2Address,
  pad,
  parseAbiParameters,
  toHex,
} from 'viem';
import { z } from 'zod';

import { OxideAccountAbi, OxideAccountBytecode, OxideAccountFactoryAbi } from './artifacts.js';
import { type ContractWriteResult, type WriteOptions, maybeWaitForReceipt } from './write_receipt.js';
import { bytes32Schema } from './zod.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type R1KeyArg = { qx: Hex; qy: Hex };
export const r1KeyArgSchema = z.object({ qx: bytes32Schema, qy: bytes32Schema });
export type AuthKeyEntry = { key: R1KeyArg; metadata: Hex };

/// A WebAuthn assertion as the account's `_rawSignatureValidation` expects to decode it.
export type WebAuthnAuthArg = {
  r: Hex;
  s: Hex;
  challengeIndex: bigint;
  typeIndex: bigint;
  authenticatorData: Hex;
  clientDataJSON: string;
};

/// A single call in an ERC-7821 batch.
export type Call = { target: Address; value: bigint; data: Hex };

/// ERC-7821 single-batch mode (CALLTYPE_BATCH, EXECTYPE_DEFAULT, no opData).
const EXECUTE_BATCH_MODE = pad('0x01', { size: 32, dir: 'right' });

// ---------------------------------------------------------------------------
// Factory: deterministic deployment from a bootstrap key
// ---------------------------------------------------------------------------

/// The deterministic account address for `bootstrap`, whether or not it is deployed.
export async function predictAccountAddress(
  publicClient: PublicClient,
  factory: Address,
  bootstrap: Address,
): Promise<Address> {
  return (await publicClient.readContract({
    address: factory,
    abi: OxideAccountFactoryAbi,
    functionName: 'predictAccountAddress',
    args: [bootstrap],
  } as any)) as Address;
}

/// {@link predictAccountAddress} computed off-chain.
export function predictAccountAddressLocally(factory: Address, bootstrap: Address): Address {
  const initCode = concatHex([OxideAccountBytecode, encodeAbiParameters([{ type: 'address' }], [bootstrap])]);
  return getCreate2Address({ from: factory, salt: pad('0x', { size: 32 }), bytecode: initCode });
}

/// Deploys the account for `bootstrap`.
export async function deployAccount(
  walletClient: WalletClient,
  publicClient: PublicClient,
  factory: Address,
  bootstrap: Address,
  options: WriteOptions = {},
): Promise<{ account: Address } & ContractWriteResult> {
  const account = predictAccountAddressLocally(factory, bootstrap);
  const txHash = (await walletClient.writeContract({
    address: factory,
    abi: OxideAccountFactoryAbi,
    functionName: 'deploy',
    args: [bootstrap],
  } as any)) as Hex;
  return { account, ...(await maybeWaitForReceipt(publicClient, txHash, options)) };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/// The bootstrap key that signs UserOps until the first r1 key is registered.
export async function getBootstrapOwner(publicClient: PublicClient, account: Address): Promise<Address> {
  return (await publicClient.readContract({
    address: account,
    abi: OxideAccountAbi,
    functionName: 'bootstrapOwner',
  } as any)) as Address;
}

/// The full r1 key set, in storage order (the index of each key is its position here). Empty while the
/// bootstrap key still controls the account.
export async function getAuthKeys(publicClient: PublicClient, account: Address): Promise<AuthKeyEntry[]> {
  return (await publicClient.readContract({
    address: account,
    abi: OxideAccountAbi,
    functionName: 'getAuthKeys',
  } as any)) as AuthKeyEntry[];
}

/// The value stored under `key` in the account's KV store ('0x' if unset).
export async function getAccountData(publicClient: PublicClient, account: Address, key: Hex): Promise<Hex> {
  return (await publicClient.readContract({
    address: account,
    abi: OxideAccountAbi,
    functionName: 'getData',
    args: [key],
  } as any)) as Hex;
}

// ---------------------------------------------------------------------------
// Account-side UserOp encoding
// ---------------------------------------------------------------------------

/// The UserOp signature once r1 keys exist: a key index followed by the WebAuthn assertion. The assertion
/// is encoded as a flat tuple (not a wrapped struct) so `WebAuthn.tryDecodeAuth` reads it directly.
export function encodeR1UserOpSignature(keyIndex: bigint, auth: WebAuthnAuthArg): Hex {
  const encodedAuth = encodeAbiParameters(
    parseAbiParameters(
      'bytes32 r,bytes32 s,uint256 challengeIndex,uint256 typeIndex,bytes authenticatorData,string clientDataJSON',
    ),
    [auth.r, auth.s, auth.challengeIndex, auth.typeIndex, auth.authenticatorData, auth.clientDataJSON],
  );
  return concatHex([pad(toHex(keyIndex), { size: 32 }), encodedAuth]);
}

/// The UserOp signature while the account has no r1 keys: the bootstrap key's raw 65-byte ECDSA signature
/// over the userOpHash, with no further encoding.
export function signK1UserOpHash(bootstrap: PrivateKeyAccount, userOpHash: Hex): Promise<Hex> {
  return bootstrap.sign({ hash: userOpHash });
}

/// Encodes `OxideAccount.execute(mode, executionData)` calldata for a batch of calls. This is the
/// UserOp `callData` that the EntryPoint invokes on the account; the calls then run as the account.
export function encodeExecuteBatch(calls: Call[]): Hex {
  const executionData = encodeAbiParameters(parseAbiParameters('(address target,uint256 value,bytes data)[]'), [calls]);
  return encodeFunctionData({
    abi: OxideAccountAbi,
    functionName: 'execute',
    args: [EXECUTE_BATCH_MODE, executionData],
  });
}

/// Encodes `addAuthKey(key, metadata)` calldata — the account calls itself with this inside an execute batch.
export function encodeAddAuthKey(key: R1KeyArg, metadata: Hex): Hex {
  return encodeFunctionData({ abi: OxideAccountAbi, functionName: 'addAuthKey', args: [key, metadata] });
}

/// Encodes `setData(key, value)` calldata — the account calls itself with this inside an execute batch.
export function encodeSetData(key: Hex, value: Hex): Hex {
  return encodeFunctionData({ abi: OxideAccountAbi, functionName: 'setData', args: [key, value] });
}
