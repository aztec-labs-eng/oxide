import { callResolve } from '@oxide/l1-contracts';
import type { R1PublicKeyArg, WebAuthnAuthArg } from '@oxide/l1-contracts';

import { p256 } from '@noble/curves/p256';
import { createHash } from 'node:crypto';
import { type Address, type Hex, type PublicClient, bytesToHex, hexToBytes, keccak256, toBytes } from 'viem';

export async function expectOffchainLookup(
  publicClient: PublicClient,
  registry: Address,
  name: Hex,
  data: Hex,
): Promise<{
  sender: Address;
  urls: string[];
  callData: Hex;
  callbackFunction: Hex;
  extraData: Hex;
}> {
  try {
    await callResolve(publicClient, registry, name, data);
  } catch (err) {
    const decoded = findDecodedError(err);
    if (decoded.errorName !== 'OffchainLookup') {
      throw err;
    }
    const [sender, urls, callData, callbackFunction, extraData] = decoded.args as [Address, string[], Hex, Hex, Hex];
    return { sender, urls, callData, callbackFunction, extraData };
  }
  throw new Error('resolve unexpectedly returned instead of reverting with OffchainLookup');
}

// TODO: Find a proper place for these stuffs in packages.

export function webAuthnSign(privateKey: bigint, challenge: Hex): WebAuthnAuthArg {
  const clientDataJSON = `{"type":"webauthn.get","challenge":"${Buffer.from(hexToBytes(challenge)).toString(
    'base64url',
  )}"}`;
  const authenticatorData = bytesToHex(
    Buffer.concat([Buffer.from(hexToBytes(keccak256(toBytes('rpIdHash')))), Buffer.from([0x01]), Buffer.alloc(4)]),
  );
  const messageHash = sha256(
    Buffer.concat([Buffer.from(hexToBytes(authenticatorData)), sha256(Buffer.from(clientDataJSON))]),
  );
  const signature = p256.sign(messageHash, privateKey, { lowS: true });

  return {
    r: bytes32(signature.r),
    s: bytes32(signature.s),
    challengeIndex: 23n,
    typeIndex: 1n,
    authenticatorData,
    clientDataJSON,
  };
}

export function privateR1KeyToPublicKey(privateKey: bigint): R1PublicKeyArg {
  const publicKey = p256.getPublicKey(privateKey, false);
  return {
    qx: bytes32(BigInt(bytesToHex(publicKey.subarray(1, 33)))),
    qy: bytes32(BigInt(bytesToHex(publicKey.subarray(33, 65)))),
  };
}

export function bytes32(value: bigint): Hex {
  return `0x${value.toString(16).padStart(64, '0')}`;
}

type DecodedContractError = {
  errorName?: string;
  args?: readonly unknown[];
};

function findDecodedError(err: unknown): DecodedContractError {
  let cursor: unknown = err;
  while (cursor && typeof cursor === 'object') {
    const data = (cursor as { data?: unknown }).data;
    if (data && typeof data === 'object' && 'errorName' in data) {
      return data as DecodedContractError;
    }
    cursor = (cursor as { cause?: unknown }).cause;
  }
  throw err;
}

function sha256(data: Uint8Array): Buffer {
  return createHash('sha256').update(data).digest();
}

export function rpcUrl(): string {
  const url = process.env.ANVIL_RPC_URL;
  if (!url) {
    throw new Error('ANVIL_RPC_URL was not set by global setup');
  }
  return url;
}

export function hashToScalar(label: string, modulus: bigint): bigint {
  const scalar = BigInt(keccak256(toBytes(label))) % modulus;
  return scalar === 0n ? 1n : scalar;
}
