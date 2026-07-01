import {
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  getCreate2Address,
  keccak256,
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

const UPGRADE_TYPEHASH = keccak256(
  new TextEncoder().encode('OxideAccountUpgrade(uint256 chainId,address account,bytes32 qx,bytes32 qy,bytes metadata)'),
);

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
// One-way handover from the bootstrap key to r1 keys
// ---------------------------------------------------------------------------

/// The digest the bootstrap key must sign (as an EIP-191 personal message) to authorize the one-way
/// handover to `key` with `metadata`. Sign with
/// `walletClient.signMessage({ account: bootstrap, message: { raw: digest } })`.
export function buildUpgradeDigest(chainId: bigint | number, account: Address, key: R1KeyArg, metadata: Hex): Hex {
  return keccak256(
    encodeAbiParameters(parseAbiParameters('bytes32,uint256,address,bytes32,bytes32,bytes32'), [
      UPGRADE_TYPEHASH,
      BigInt(chainId),
      account,
      key.qx,
      key.qy,
      keccak256(metadata),
    ]),
  );
}

/// Installs the first r1 key and retires the bootstrap key. `k1Sig` is the bootstrap key's signature over
/// `buildUpgradeDigest`; anyone may relay this call.
export async function upgradeToR1(
  walletClient: WalletClient,
  publicClient: PublicClient,
  account: Address,
  key: R1KeyArg,
  metadata: Hex,
  k1Sig: Hex,
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  const txHash = (await walletClient.writeContract({
    address: account,
    abi: OxideAccountAbi,
    functionName: 'upgradeToR1',
    args: [key, metadata, k1Sig],
  } as any)) as Hex;
  return maybeWaitForReceipt(publicClient, txHash, options);
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/// The bootstrap key that controlled the account before its r1 handover.
export async function getBootstrapOwner(publicClient: PublicClient, account: Address): Promise<Address> {
  return (await publicClient.readContract({
    address: account,
    abi: OxideAccountAbi,
    functionName: 'bootstrapOwner',
  } as any)) as Address;
}

/// Whether the one-way handover to r1 keys has happened.
export async function isUpgraded(publicClient: PublicClient, account: Address): Promise<boolean> {
  return (await publicClient.readContract({
    address: account,
    abi: OxideAccountAbi,
    functionName: 'upgraded',
  } as any)) as boolean;
}

/// The full r1 key set, in storage order (the index of each key is its position here).
export async function getAuthKeys(publicClient: PublicClient, account: Address): Promise<AuthKeyEntry[]> {
  return (await publicClient.readContract({
    address: account,
    abi: OxideAccountAbi,
    functionName: 'getAuthKeys',
  } as any)) as AuthKeyEntry[];
}

// ---------------------------------------------------------------------------
// Account-side UserOp encoding
// ---------------------------------------------------------------------------

/// Encodes the account UserOp signature: a key index followed by the WebAuthn assertion. The
/// assertion is encoded as a flat tuple (not a wrapped struct) so `WebAuthn.tryDecodeAuth` reads it
/// directly.
export function encodeUserOpSignature(keyIndex: bigint, auth: WebAuthnAuthArg): Hex {
  const encodedAuth = encodeAbiParameters(
    parseAbiParameters(
      'bytes32 r,bytes32 s,uint256 challengeIndex,uint256 typeIndex,bytes authenticatorData,string clientDataJSON',
    ),
    [auth.r, auth.s, auth.challengeIndex, auth.typeIndex, auth.authenticatorData, auth.clientDataJSON],
  );
  return concatHex([pad(toHex(keyIndex), { size: 32 }), encodedAuth]);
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
