import { p256 } from '@noble/curves/nist.js';
import {
  type Address,
  type Hex,
  type PrivateKeyAccount,
  type PublicClient,
  type WalletClient,
  bytesToBigInt,
  concatBytes,
  concatHex,
  domainSeparator,
  encodeAbiParameters,
  encodeFunctionData,
  getContractAddress,
  getCreate2Address,
  hexToBytes,
  isHex,
  keccak256,
  pad,
  parseAbiParameters,
  sha256,
  size,
  toBytes,
  toHex,
} from 'viem';

import { OxideAccountAbi, OxideAccountFactoryAbi } from './artifacts.js';
import { type ContractWriteResult, type WriteOptions, maybeWaitForReceipt } from './write_receipt.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type R1PublicKeyArg = { qx: Hex; qy: Hex };
export type AuthKeyEntry = { key: R1PublicKeyArg; metadata: Hex };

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
  const implementation = getContractAddress({ from: factory, nonce: 1n });
  const args = encodeAbiParameters([{ type: 'address' }], [bootstrap]);
  // Byte-for-byte port of OZ `Clones.sol::_cloneCodeWithImmutableArgs` (the init code the factory clones
  // with): 0x61 ++ uint16(args.length + 0x2d) ++ 3d81600a3d39f3363d3d373d3d3d363d73 ++ implementation ++
  // 5af43d82803e903d91602b57fd5bf3 ++ args.
  const initCode = concatHex([
    '0x61',
    pad(toHex(size(args) + 0x2d), { size: 2 }),
    '0x3d81600a3d39f3363d3d373d3d3d363d73',
    implementation,
    '0x5af43d82803e903d91602b57fd5bf3',
    args,
  ]);
  return getCreate2Address({ from: factory, salt: pad('0x', { size: 32 }), bytecode: initCode });
}

/// ERC-4337 `initCode` deploying the account for `bootstrap`: the factory address followed by the
/// `deploy(bootstrap)` calldata. A UserOp carrying it deploys the account during validation, so deployment
/// and the op's calls ride a single bundle.
export function encodeAccountInitCode(factory: Address, bootstrap: Address): Hex {
  return concatHex([
    factory,
    encodeFunctionData({ abi: OxideAccountFactoryAbi, functionName: 'deploy', args: [bootstrap] }),
  ]);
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
// ERC-1271
// ---------------------------------------------------------------------------

const PERSONAL_SIGN_TYPEHASH = keccak256(toBytes('PersonalSign(bytes prefixed)'));

/// The ERC-7739 PersonalSign digest the account validates through `isValidSignature(hash, signature)`: the
/// signer signs this, not `hash`.
export function accountPersonalSignHash(account: Address, chainId: number, hash: Hex): Hex {
  const separator = domainSeparator({
    domain: { name: 'OxideAccount', version: '1', chainId, verifyingContract: account },
  });
  const structHash = keccak256(
    encodeAbiParameters(parseAbiParameters('bytes32, bytes32'), [PERSONAL_SIGN_TYPEHASH, hash]),
  );
  return keccak256(concatHex(['0x1901', separator, structHash]));
}

// ---------------------------------------------------------------------------
// Account-side UserOp encoding
// ---------------------------------------------------------------------------

/// Produce a UserOp signature with an r1 key.
export function encodeR1UserOpSignature(keyIndex: bigint, auth: WebAuthnAuthArg): Hex {
  const encodedAuth = encodeAbiParameters(
    parseAbiParameters(
      'bytes32 r,bytes32 s,uint256 challengeIndex,uint256 typeIndex,bytes authenticatorData,string clientDataJSON',
    ),
    [auth.r, auth.s, auth.challengeIndex, auth.typeIndex, auth.authenticatorData, auth.clientDataJSON],
  );
  return concatHex([pad(toHex(keyIndex), { size: 32 }), encodedAuth]);
}

/// Produce a UserOp signature with the bootstrap key.
export function signK1UserOpHash(bootstrap: PrivateKeyAccount, userOpHash: Hex): Promise<Hex> {
  return bootstrap.sign({ hash: userOpHash });
}

/// Gas-estimation stand-in for a bootstrap-key signature
export const DUMMY_K1_SIGNATURE: Hex =
  '0xfffffffffffffffffffffffffffffff0000000000000000000000000000000007aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1c';

/// Gas-estimation stand-in for an r1/WebAuthn signature by the key at `keyIndex`
export function dummyR1Signature(keyIndex: bigint): Hex {
  return encodeR1UserOpSignature(keyIndex, {
    r: `0x${'7a'.repeat(32)}`,
    s: `0x${'7a'.repeat(32)}`,
    challengeIndex: 23n,
    typeIndex: 1n,
    authenticatorData: concatHex([keccak256(toBytes('rpIdHash')), '0x05', '0x00000000']),
    clientDataJSON: `{"type":"webauthn.get","challenge":"${'A'.repeat(43)}"}`,
  });
}

// ---------------------------------------------------------------------------
// Account-side UserOp signature verification
// ---------------------------------------------------------------------------

/**
 * The verdict of `verifyR1UserOpSignature`. `keyIndex` is the key the signature names, present as soon as the first
 * word decodes, so a refused signature still tells the caller which key it meant.
 */
export type R1UserOpSignatureCheck =
  | { valid: true; keyIndex: bigint }
  | { valid: false; keyIndex?: bigint; reason: string };

const WEBAUTHN_GET_TYPE = new TextEncoder().encode('"type":"webauthn.get"');
const WORD = 1n << 256n;
const P256_HALF_N = p256.CURVE.n / 2n;
/// The smallest assertion body `WebAuthn.tryDecodeAuth` decodes: six 32-byte words.
const MIN_AUTH_BODY = 0xc0n;

/**
 * Checks a UserOp signature as `OxideAccount._rawSignatureValidation` does: the key index word, then OpenZeppelin's
 * `WebAuthn.verify` with user verification required, `userOpHash` as the challenge and `key` as the P-256 public key.
 * Pure and chain-free: a client runs it before it commits to a signed UserOp it stored earlier.
 *
 * It checks one key. The account verifies with the key at `keyIndex` in its own list and refuses an index at or past
 * the end of the list; the caller does the same with `getAuthKeys`, because this function cannot see the list. It
 * never throws: malformed input is a refusal with a reason.
 */
export function verifyR1UserOpSignature(signature: Hex, userOpHash: Hex, key: R1PublicKeyArg): R1UserOpSignatureCheck {
  if (!isHex(signature, { strict: true })) {
    return { valid: false, reason: 'not hex' };
  }
  if (signature.length % 2 !== 0) {
    return { valid: false, reason: 'not whole bytes' };
  }
  const bytes = hexToBytes(signature);
  if (bytes.length < 32) {
    return { valid: false, reason: 'no key index' };
  }
  const keyIndex = bytesToBigInt(bytes.subarray(0, 32));
  const refuse = (reason: string): R1UserOpSignatureCheck => ({ valid: false, keyIndex, reason });
  if (!isWord(userOpHash)) {
    return refuse('the hash is not 32 bytes');
  }
  const auth = decodeAuth(bytes.subarray(32));
  if (!auth) {
    return refuse('the assertion does not decode');
  }
  const { authenticatorData, clientDataJSON } = auth;
  if (authenticatorData.length < 37) {
    return refuse('the authenticator data is short');
  }
  const flags = authenticatorData[32];
  const present = (flags & 0x01) !== 0;
  const verified = (flags & 0x04) !== 0;
  const backupEligible = (flags & 0x08) !== 0;
  const backedUp = (flags & 0x10) !== 0;
  if (!present || !verified || (!backupEligible && backedUp)) {
    return refuse('the flags');
  }
  if (!typeAt(clientDataJSON, auth.typeIndex)) {
    return refuse('the type');
  }
  const challenge = new TextEncoder().encode(`"challenge":"${base64url(hexToBytes(userOpHash))}"`);
  if (!bytesAt(clientDataJSON, auth.challengeIndex, challenge)) {
    return refuse('the challenge');
  }
  if (auth.r === 0n || auth.r >= p256.CURVE.n || auth.s === 0n || auth.s > P256_HALF_N) {
    return refuse("the signature's range");
  }
  if (!isWord(key.qx) || !isWord(key.qy)) {
    return refuse('the key');
  }
  const publicKey = concatBytes([new Uint8Array([0x04]), hexToBytes(key.qx), hexToBytes(key.qy)]);
  const message = sha256(concatBytes([authenticatorData, sha256(clientDataJSON, 'bytes')]), 'bytes');
  const compact = concatBytes([hexToBytes(toHex(auth.r, { size: 32 })), hexToBytes(toHex(auth.s, { size: 32 }))]);
  let valid = false;
  try {
    // `format` pins the two-word split: left to guess, noble tries DER first and judges a different pair.
    valid = p256.verify(compact, message, publicKey, { lowS: true, prehash: false, format: 'compact' });
  } catch {
    valid = false;
  }
  return valid ? { valid: true, keyIndex } : refuse('the signature does not verify');
}

/// Exactly 32 bytes of strict hex, the shape `getAuthKeys` and `getUserOpHash` return.
function isWord(value: Hex): boolean {
  return isHex(value, { strict: true }) && value.length === 66;
}

type DecodedAuth = {
  r: bigint;
  s: bigint;
  challengeIndex: bigint;
  typeIndex: bigint;
  authenticatorData: Uint8Array;
  clientDataJSON: Uint8Array;
};

/// `WebAuthn.tryDecodeAuth`: the four value words, then the two tails at the offsets the body names, each offset and
/// length checked against the body as the contract checks it. Undefined where the contract returns false.
function decodeAuth(body: Uint8Array): DecodedAuth | undefined {
  const length = BigInt(body.length);
  if (length < MIN_AUTH_BODY) {
    return undefined;
  }
  const word = (at: bigint): bigint => bytesToBigInt(body.subarray(Number(at), Number(at) + 32));
  const authOffset = word(0x80n);
  const clientOffset = word(0xa0n);
  if (length - 32n < authOffset || length - 32n < clientOffset) {
    return undefined;
  }
  const authLength = word(authOffset);
  const clientLength = word(clientOffset);
  if (length - authOffset - 32n < authLength || length - clientOffset - 32n < clientLength) {
    return undefined;
  }
  const tail = (offset: bigint, size: bigint): Uint8Array =>
    body.subarray(Number(offset) + 32, Number(offset + 32n + size));
  return {
    r: word(0n),
    s: word(0x20n),
    challengeIndex: word(0x40n),
    typeIndex: word(0x60n),
    authenticatorData: tail(authOffset, authLength),
    clientDataJSON: tail(clientOffset, clientLength),
  };
}

/// Whether `"type":"webauthn.get"` sits at `typeIndex` as `WebAuthn._validateExpectedTypeHash` reads it: 21 bytes at
/// that index into the string's memory, where the offset wraps at 2^256 into the length word in front of the data.
function typeAt(clientData: Uint8Array, typeIndex: bigint): boolean {
  if (BigInt(clientData.length) <= (typeIndex + 20n) % WORD) {
    return false;
  }
  const memory = concatBytes([hexToBytes(toHex(clientData.length, { size: 32 })), clientData]);
  const at = Number((typeIndex + 32n) % WORD);
  return WEBAUTHN_GET_TYPE.every((byte, i) => memory[at + i] === byte);
}

/// Whether `needle` sits in `haystack` at `at`, as `WebAuthn._validateChallenge` compares its clamped slice.
function bytesAt(haystack: Uint8Array, at: bigint, needle: Uint8Array): boolean {
  if (at + BigInt(needle.length) > BigInt(haystack.length)) {
    return false;
  }
  const start = Number(at);
  return needle.every((byte, i) => haystack[start + i] === byte);
}

/// `Base64.encodeURL`: base64url with no padding. `btoa` so the function runs where `Buffer` does not.
function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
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

/// Encodes `addAuthKey(key, metadata)` calldata
export function encodeAddAuthKey(key: R1PublicKeyArg, metadata: Hex): Hex {
  return encodeFunctionData({ abi: OxideAccountAbi, functionName: 'addAuthKey', args: [key, metadata] });
}

/// Encodes `removeAuthKey(index, expectedKey)` calldata
export function encodeRemoveAuthKey(index: bigint, expectedKey: R1PublicKeyArg): Hex {
  return encodeFunctionData({ abi: OxideAccountAbi, functionName: 'removeAuthKey', args: [index, expectedKey] });
}

/// Encodes `setData(key, value)` calldata
export function encodeSetData(key: Hex, value: Hex): Hex {
  return encodeFunctionData({ abi: OxideAccountAbi, functionName: 'setData', args: [key, value] });
}
