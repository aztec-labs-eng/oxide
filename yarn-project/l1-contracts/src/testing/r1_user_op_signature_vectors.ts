/**
 * Test support for `verifyR1UserOpSignature`: a software P-256 key that makes WebAuthn assertions over any bytes a
 * test shapes, and the table of UserOp signature vectors with the verdict the account gives each one. The unit test
 * runs the table through the export; the account e2e runs it through `validateUserOp` and demands the same verdicts.
 *
 * The private scalar is in memory, so this key gives none of the protection a passkey gives. Tests only.
 */
import { p256 } from '@noble/curves/nist.js';
import {
  type Hex,
  bytesToBigInt,
  bytesToHex,
  concatBytes,
  concatHex,
  hexToBytes,
  keccak256,
  sha256,
  stringToBytes,
  toHex,
} from 'viem';

import { type R1PublicKeyArg, type WebAuthnAuthArg, encodeR1UserOpSignature } from '../account.js';

const RP_ID = 'vectors.passkey.test';
const ORIGIN = `https://${RP_ID}`;
/** authenticatorData flags: user present (0x01) and user verified (0x04). */
const FLAGS_UP_UV = 0x05;

/** A P-256 key that signs WebAuthn assertions in memory, so a test can shape every byte the account checks. */
export class SoftwareR1Key {
  readonly key: R1PublicKeyArg;

  constructor(readonly scalar: bigint) {
    const uncompressed = p256.getPublicKey(scalar, false);
    this.key = { qx: bytesToHex(uncompressed.subarray(1, 33)), qy: bytesToHex(uncompressed.subarray(33, 65)) };
  }

  /** A key whose scalar comes from `label`, so every run gets the same key. */
  static fromLabel(label: string): SoftwareR1Key {
    const scalar = BigInt(keccak256(stringToBytes(label))) % p256.CURVE.n;
    return new SoftwareR1Key(scalar === 0n ? 1n : scalar);
  }

  /** `r` and `s` over `sha256(authenticatorData ‖ sha256(clientDataJSON))`, low s, as an authenticator signs. */
  signClientData(
    clientDataJSON: Uint8Array,
    authenticatorData: Uint8Array = authData(FLAGS_UP_UV),
  ): { r: Hex; s: Hex } {
    const signature = p256.sign(assertionDigest(authenticatorData, clientDataJSON), this.scalar, { lowS: true });
    return { r: toHex(signature.r, { size: 32 }), s: toHex(signature.s, { size: 32 }) };
  }

  /** An assertion of `userOpHash` with realistic client data, in the shape the encoder takes. */
  assert(userOpHash: Hex): WebAuthnAuthArg {
    const clientDataJSON = `{"type":"webauthn.get","challenge":"${base64url(userOpHash)}","origin":"${ORIGIN}","crossOrigin":false}`;
    const authenticatorData = authData(FLAGS_UP_UV);
    return {
      ...this.signClientData(stringToBytes(clientDataJSON), authenticatorData),
      challengeIndex: BigInt(clientDataJSON.indexOf('"challenge"')),
      typeIndex: BigInt(clientDataJSON.indexOf('"type"')),
      authenticatorData: bytesToHex(authenticatorData),
      clientDataJSON,
    };
  }

  /** The UserOp signature for `userOpHash` under `keyIndex`. */
  sign(userOpHash: Hex, keyIndex = 0n): Hex {
    return encodeR1UserOpSignature(keyIndex, this.assert(userOpHash));
  }
}

/** A signature vector: the account's verdict, and whether the account reaches it by reverting. */
export type R1UserOpSignatureVector = { signature: Hex; valid: boolean; reverts?: true };

/**
 * The vector table for an account that holds `root` at index 0 and `backup` at index 1, each vector with the verdict
 * the deployed account gives it. Names are the wallet's, so its parity case maps one to one.
 */
export function r1UserOpSignatureVectors(
  root: SoftwareR1Key,
  backup: SoftwareR1Key,
  userOpHash: Hex,
): Record<string, R1UserOpSignatureVector> {
  const auth = root.assert(userOpHash);
  const clientData = stringToBytes(auth.clientDataJSON);
  const authenticatorData = hexToBytes(auth.authenticatorData);
  const flagged = (flags: number): Uint8Array => {
    const shaped = new Uint8Array(authenticatorData);
    shaped[32] = flags;
    return shaped;
  };
  const withFlags = (flags: number): Hex => bytesToHex(flagged(flags));
  const signed: RawAssertion = { ...auth, authenticatorData, clientDataJSON: clientData };
  /** An assertion `root` signs over `bytes` as its client data and `signedAuthData`, its fields at the indexes given. */
  const signedAt = (
    bytes: Uint8Array,
    at: { challengeIndex: bigint; typeIndex: bigint },
    signedAuthData = authenticatorData,
  ): Hex =>
    rawSignature(0n, {
      ...root.signClientData(bytes, signedAuthData),
      ...at,
      authenticatorData: signedAuthData,
      clientDataJSON: bytes,
    });
  /** `signedAt`, the indexes of the real assertion moved by `shift`. */
  const signedOver = (bytes: Uint8Array, shift: bigint, signedAuthData = authenticatorData): Hex =>
    signedAt(bytes, { challengeIndex: auth.challengeIndex + shift, typeIndex: auth.typeIndex + shift }, signedAuthData);
  // The account reads the type field from the string's memory, where the index wraps into the length word: client
  // data of a length ending in the field's opening quote, opening with the rest of the field, passes at the last index.
  const typeAtWrap = (1n << 256n) - 1n;
  const challengeField = /"challenge":"[^"]*"/.exec(auth.clientDataJSON)![0];
  const throughLengthWord = new Uint8Array(0x122).fill(0x20);
  throughLengthWord.set(stringToBytes(`type":"webauthn.get",${challengeField}`));
  const standard = assertionBody(signed);
  /** `standard` with the authenticator data's offset word (at 0x80) or length word (at 0xc0) replaced. */
  const withWord = (at: number, value: bigint): Uint8Array => {
    const shaped = new Uint8Array(standard);
    shaped.set(word(value), at);
    return shaped;
  };
  const unpadded = assertionBody(signed, { padded: false });
  const unpaddedClientFirst = assertionBody(signed, { clientDataFirst: true, padded: false });
  // The client tail starts inside the authenticator data: its length word's top four bytes are the counter's zeros.
  const clientTail = tail(clientData);
  const overlapping = concatBytes([
    hexToBytes(auth.r),
    hexToBytes(auth.s),
    word(auth.challengeIndex),
    word(auth.typeIndex),
    word(0xc0n),
    word(0xc0n + 32n + BigInt(authenticatorData.length) - 4n),
    word(BigInt(authenticatorData.length)),
    authenticatorData,
    clientTail.subarray(4),
  ]);
  const challengeLast = stringToBytes(`{"type":"webauthn.get",${challengeField}`);

  const valid = (signature: Hex): R1UserOpSignatureVector => ({ signature, valid: true });
  const invalid = (signature: Hex): R1UserOpSignatureVector => ({ signature, valid: false });
  const fromAuth = (changes: Partial<WebAuthnAuthArg>): Hex => encodeR1UserOpSignature(0n, { ...auth, ...changes });
  return {
    'root key': valid(root.sign(userOpHash)),
    'backup key at its index': valid(backup.sign(userOpHash, 1n)),
    "root key under the backup's index": invalid(root.sign(userOpHash, 1n)),
    'index past the keys': invalid(root.sign(userOpHash, 2n)),
    'a key not on the account': invalid(SoftwareR1Key.fromLabel('a key not on the account').sign(userOpHash)),
    'another hash': invalid(root.sign(keccak256(userOpHash))),
    'no user verification': invalid(fromAuth({ authenticatorData: withFlags(0x01) })),
    'no user presence': invalid(fromAuth({ authenticatorData: withFlags(0x04) })),
    'backed up without eligibility': invalid(fromAuth({ authenticatorData: withFlags(0x15) })),
    'high s': invalid(fromAuth({ s: toHex(p256.CURVE.n - BigInt(auth.s), { size: 32 }) })),
    'type index off by one': invalid(fromAuth({ typeIndex: auth.typeIndex + 1n })),
    'challenge index off by one': invalid(fromAuth({ challengeIndex: auth.challengeIndex + 1n })),
    'a challenge index past the end': invalid(fromAuth({ challengeIndex: (1n << 256n) - 1n })),
    'a signed challenge at the end of the client data': valid(
      signedAt(challengeLast, { challengeIndex: 23n, typeIndex: 1n }),
    ),
    'short authenticator data': invalid(fromAuth({ authenticatorData: bytesToHex(authenticatorData.subarray(0, 36)) })),
    'a byte-order mark before the client data': invalid(fromAuth({ clientDataJSON: `\uFEFF${auth.clientDataJSON}` })),
    // Bytes no string holds: the account takes the raw bytes.
    'a byte after the client data no string holds': invalid(
      rawSignature(0n, { ...signed, clientDataJSON: concatBytes([clientData, new Uint8Array([0xff])]) }),
    ),
    // Signed over bytes no string holds: the account accepts them.
    'a signed byte-order mark before the client data': valid(
      signedOver(concatBytes([new Uint8Array([0xef, 0xbb, 0xbf]), clientData]), 3n),
    ),
    'a signed byte after the client data': valid(signedOver(concatBytes([clientData, new Uint8Array([0xff])]), 0n)),
    // Signed with the flags as given: only the flag policy can refuse these.
    'signed without user verification': invalid(signedOver(clientData, 0n, flagged(0x01))),
    'signed without user presence': invalid(signedOver(clientData, 0n, flagged(0x04))),
    'signed backed up without eligibility': invalid(signedOver(clientData, 0n, flagged(0x15))),
    'signed backup eligible': valid(signedOver(clientData, 0n, flagged(0x0d))),
    'signed backed up': valid(signedOver(clientData, 0n, flagged(0x1d))),
    'signed with an unrelated flag bit': valid(signedOver(clientData, 0n, flagged(0x45))),
    'signed short authenticator data': invalid(signedOver(clientData, 0n, authenticatorData.subarray(0, 36))),
    'type index at the wrap': invalid(fromAuth({ typeIndex: typeAtWrap })),
    'signed type read through the length word': valid(
      signedAt(throughLengthWord, { challengeIndex: 21n, typeIndex: typeAtWrap }),
    ),
    'signed type read through a length word one short': invalid(
      signedAt(throughLengthWord.subarray(0, 0x121), { challengeIndex: 21n, typeIndex: typeAtWrap }),
    ),
    // The account loads memory at the index before its bound check can stop it, and runs out of gas.
    'a type index far past the data': { ...invalid(fromAuth({ typeIndex: 1n << 255n })), reverts: true },
    'r is zero': invalid(fromAuth({ r: toHex(0n, { size: 32 }) })),
    's is zero': invalid(fromAuth({ s: toHex(0n, { size: 32 }) })),
    'r is the group order': invalid(fromAuth({ r: toHex(p256.CURVE.n, { size: 32 }) })),
    // Layouts the account's decoder accepts or refuses, laid out by hand.
    'a signed assertion with the client data laid out first': valid(
      rawSignature(0n, signed, { clientDataFirst: true }),
    ),
    'a signed assertion with trailing bytes': valid(
      rawSignature(0n, signed, { trailing: new Uint8Array([0xde, 0xad]) }),
    ),
    'a signed assertion with unpadded, unaligned tails': valid(signatureOf(0n, unpadded)),
    'a signed assertion with overlapping tails': valid(signatureOf(0n, overlapping)),
    'an assertion of 160 zero bytes': invalid(signatureOf(0n, new Uint8Array(160))),
    'an assertion whose offset points past the end': invalid(signatureOf(0n, withWord(0x80, BigInt(standard.length)))),
    'an assertion whose length runs past the end': invalid(signatureOf(0n, withWord(0xc0, BigInt(standard.length)))),
    'an assertion whose offset has the high bit set': invalid(signatureOf(0n, withWord(0x80, 1n << 255n))),
    'an assertion whose length has the high bit set': invalid(signatureOf(0n, withWord(0xc0, 1n << 255n))),
    'an assertion whose client data runs one byte past the end': invalid(
      signatureOf(0n, unpadded.subarray(0, unpadded.length - 1)),
    ),
    'an assertion whose authenticator data runs one byte past the end': invalid(
      signatureOf(0n, unpaddedClientFirst.subarray(0, unpaddedClientFirst.length - 1)),
    ),
    'no key index': invalid('0x'),
    'undecodable assertion': invalid(`0x${'00'.repeat(32)}dead`),
  };
}

/** The key a signature's index names in `keys`, or undefined where the account refuses the index itself. */
export function keyForVector(keys: readonly R1PublicKeyArg[], signature: Hex): R1PublicKeyArg | undefined {
  const bytes = hexToBytes(signature);
  if (bytes.length < 32) {
    return undefined;
  }
  const index = bytesToBigInt(bytes.subarray(0, 32));
  return index < BigInt(keys.length) ? keys[Number(index)] : undefined;
}

/**
 * A 64-byte `r ‖ s` that also parses as DER, with the key recovered from the DER pair over the assertion's digest. A
 * verifier that lets the P-256 library parse the bytes accepts it: the library tries DER first. The account takes
 * the two words and refuses it. `digest` is what the library verifies, for a test that pins that premise.
 */
export function derShapedSignature(userOpHash: Hex): { signature: Hex; key: R1PublicKeyArg; digest: Uint8Array } {
  // r = s, 29-byte integers with a clear top bit, so the DER encoding is exactly 64 bytes.
  const scalar = (1n << 224n) + 3n;
  const integer = concatBytes([new Uint8Array([0x02, 29]), hexToBytes(toHex(scalar, { size: 29 }))]);
  const der = concatBytes([new Uint8Array([0x30, 62]), integer, integer]);
  const clientDataJSON = stringToBytes(`{"type":"webauthn.get","challenge":"${base64url(userOpHash)}"}`);
  const authenticatorData = authData(FLAGS_UP_UV);
  const digest = assertionDigest(authenticatorData, clientDataJSON);
  const point = new p256.Signature(scalar, scalar).addRecoveryBit(0).recoverPublicKey(digest).toRawBytes(false);
  const key = { qx: bytesToHex(point.subarray(1, 33)), qy: bytesToHex(point.subarray(33, 65)) };
  const signature = rawSignature(0n, {
    r: bytesToHex(der.subarray(0, 32)),
    s: bytesToHex(der.subarray(32)),
    challengeIndex: 23n,
    typeIndex: 1n,
    authenticatorData,
    clientDataJSON,
  });
  return { signature, key, digest };
}

type RawAssertion = {
  r: Hex;
  s: Hex;
  challengeIndex: bigint;
  typeIndex: bigint;
  authenticatorData: Uint8Array;
  clientDataJSON: Uint8Array;
};

type Layout = { clientDataFirst?: boolean; trailing?: Uint8Array; padded?: boolean };

/** The 37-byte authenticator data: rpIdHash, flags, counter. */
function authData(flags: number): Uint8Array {
  return concatBytes([sha256(stringToBytes(RP_ID), 'bytes'), new Uint8Array([flags]), new Uint8Array(4)]);
}

function assertionDigest(authenticatorData: Uint8Array, clientDataJSON: Uint8Array): Uint8Array {
  return sha256(concatBytes([authenticatorData, sha256(clientDataJSON, 'bytes')]), 'bytes');
}

function base64url(hash: Hex): string {
  return Buffer.from(hexToBytes(hash)).toString('base64url');
}

function word(value: bigint): Uint8Array {
  return hexToBytes(toHex(value, { size: 32 }));
}

/** A dynamic ABI tail: the length word, then the bytes, padded to a word unless told otherwise. */
function tail(bytes: Uint8Array, padded = true): Uint8Array {
  const data = new Uint8Array(padded ? Math.ceil(bytes.length / 32) * 32 : bytes.length);
  data.set(bytes);
  return concatBytes([word(BigInt(bytes.length)), data]);
}

/**
 * The assertion body laid out by hand, as `abi.encode` lays it out unless `layout` says otherwise: `clientDataFirst`
 * puts the client data tail before the authenticator data tail, `padded: false` drops the word padding so the second
 * tail starts unaligned and the body ends with the last byte of data, `trailing` appends bytes after both.
 */
function assertionBody(assertion: RawAssertion, layout: Layout = {}): Uint8Array {
  const authTail = tail(assertion.authenticatorData, layout.padded);
  const clientTail = tail(assertion.clientDataJSON, layout.padded);
  const [first, second] = layout.clientDataFirst ? [clientTail, authTail] : [authTail, clientTail];
  const firstOffset = 0xc0n;
  const secondOffset = firstOffset + BigInt(first.length);
  const [authOffset, clientOffset] = layout.clientDataFirst ? [secondOffset, firstOffset] : [firstOffset, secondOffset];
  return concatBytes([
    hexToBytes(assertion.r),
    hexToBytes(assertion.s),
    word(assertion.challengeIndex),
    word(assertion.typeIndex),
    word(authOffset),
    word(clientOffset),
    first,
    second,
    layout.trailing ?? new Uint8Array(),
  ]);
}

function signatureOf(keyIndex: bigint, body: Uint8Array): Hex {
  return concatHex([toHex(keyIndex, { size: 32 }), bytesToHex(body)]);
}

function rawSignature(keyIndex: bigint, assertion: RawAssertion, layout?: Layout): Hex {
  return signatureOf(keyIndex, assertionBody(assertion, layout));
}
