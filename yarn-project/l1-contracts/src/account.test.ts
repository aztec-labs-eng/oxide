import { describe, expect, test } from '@jest/globals';
import { p256 } from '@noble/curves/nist.js';
import { type Hex, concatBytes, hexToBytes, keccak256, stringToBytes } from 'viem';

import { verifyR1UserOpSignature } from './account.js';
import {
  SoftwareR1Key,
  derShapedSignature,
  keyForVector,
  r1UserOpSignatureVectors,
} from './testing/r1_user_op_signature_vectors.js';

const root = SoftwareR1Key.fromLabel('root');
const backup = SoftwareR1Key.fromLabel('backup');
const keys = [root.key, backup.key];
const userOpHash = keccak256(stringToBytes('a user op'));
const vectors = r1UserOpSignatureVectors(root, backup, userOpHash);

describe('verifyR1UserOpSignature', () => {
  // The account looks the key up by the signature's index; an index past its keys is its own refusal.
  describe('as the account', () => {
    test.each(Object.entries(vectors))('%s', (_name, vector) => {
      const key = keyForVector(keys, vector.signature);
      if (!key) {
        expect(vector.valid).toBe(false);
        return;
      }
      expect(verifyR1UserOpSignature(vector.signature, userOpHash, key).valid).toBe(vector.valid);
    });

    test('returns the key index the signature names', () => {
      expect(verifyR1UserOpSignature(vectors['root key']!.signature, userOpHash, root.key)).toEqual({
        valid: true,
        keyIndex: 0n,
      });
      expect(verifyR1UserOpSignature(vectors['backup key at its index']!.signature, userOpHash, backup.key)).toEqual({
        valid: true,
        keyIndex: 1n,
      });
      expect(
        verifyR1UserOpSignature(vectors["root key under the backup's index"]!.signature, userOpHash, backup.key),
      ).toEqual({
        valid: false,
        keyIndex: 1n,
        reason: 'the signature does not verify',
      });
    });

    test.each([
      ['no key index', undefined, 'no key index'],
      ['undecodable assertion', 0n, 'the assertion does not decode'],
      ['an assertion of 160 zero bytes', 0n, 'the assertion does not decode'],
      ['an assertion whose offset points past the end', 0n, 'the assertion does not decode'],
      ['an assertion whose length runs past the end', 0n, 'the assertion does not decode'],
      ['an assertion whose offset has the high bit set', 0n, 'the assertion does not decode'],
      ['an assertion whose length has the high bit set', 0n, 'the assertion does not decode'],
      ['an assertion whose client data runs one byte past the end', 0n, 'the assertion does not decode'],
      ['an assertion whose authenticator data runs one byte past the end', 0n, 'the assertion does not decode'],
      ['short authenticator data', 0n, 'the authenticator data is short'],
      ['signed short authenticator data', 0n, 'the authenticator data is short'],
      ['no user verification', 0n, 'the flags'],
      ['signed backed up without eligibility', 0n, 'the flags'],
      ['type index off by one', 0n, 'the type'],
      ['type index at the wrap', 0n, 'the type'],
      ['signed type read through a length word one short', 0n, 'the type'],
      ['a type index far past the data', 0n, 'the type'],
      ['challenge index off by one', 0n, 'the challenge'],
      ['a challenge index past the end', 0n, 'the challenge'],
      ['another hash', 0n, 'the challenge'],
      ['a byte-order mark before the client data', 0n, 'the type'],
      ['high s', 0n, "the signature's range"],
      ['r is zero', 0n, "the signature's range"],
      ['s is zero', 0n, "the signature's range"],
      ['r is the group order', 0n, "the signature's range"],
      ['a key not on the account', 0n, 'the signature does not verify'],
      ['a byte after the client data no string holds', 0n, 'the signature does not verify'],
    ])('refuses "%s" with a reason', (name, keyIndex, reason) => {
      expect(verifyR1UserOpSignature(vectors[name]!.signature, userOpHash, root.key)).toEqual(
        keyIndex === undefined ? { valid: false, reason } : { valid: false, keyIndex, reason },
      );
    });
  });

  // An explicit key, which the account can never be given.
  describe('the verifier alone', () => {
    test('refuses a signature shaped like DER with the key recovered from its DER pair', () => {
      const { signature, key, digest } = derShapedSignature(userOpHash);
      const rs = hexToBytes(`0x${signature.slice(66, 66 + 128)}`);
      const point = concatBytes([new Uint8Array([0x04]), hexToBytes(key.qx), hexToBytes(key.qy)]);
      // The premise: given the bytes, the library reads them as DER and accepts them.
      expect(p256.verify(rs, digest, point, { lowS: true, prehash: false })).toBe(true);
      expect(verifyR1UserOpSignature(signature, userOpHash, key)).toEqual({
        valid: false,
        keyIndex: 0n,
        reason: 'the signature does not verify',
      });
    });

    test('refuses a signature that is not hex without throwing', () => {
      expect(verifyR1UserOpSignature('0xzz' as Hex, userOpHash, root.key)).toEqual({ valid: false, reason: 'not hex' });
      expect(verifyR1UserOpSignature('0xabc', userOpHash, root.key)).toEqual({
        valid: false,
        reason: 'not whole bytes',
      });
      expect(verifyR1UserOpSignature('nope' as Hex, userOpHash, root.key)).toEqual({ valid: false, reason: 'not hex' });
    });

    test('refuses a hash that is not 32 bytes without throwing', () => {
      const signature = vectors['root key']!.signature;
      const refused = { valid: false, keyIndex: 0n, reason: 'the hash is not 32 bytes' };
      expect(verifyR1UserOpSignature(signature, `0x${'00'.repeat(31)}`, root.key)).toEqual(refused);
      expect(verifyR1UserOpSignature(signature, `0x${'00'.repeat(32)}0`, root.key)).toEqual(refused);
      expect(verifyR1UserOpSignature(signature, `0x${'zz'.repeat(32)}` as Hex, root.key)).toEqual(refused);
    });

    test('refuses a key that is not two 32-byte words without throwing', () => {
      const signature = vectors['root key']!.signature;
      const refused = { valid: false, keyIndex: 0n, reason: 'the key' };
      const { qx, qy } = root.key;
      expect(verifyR1UserOpSignature(signature, userOpHash, { qx: `0x01${'00'.repeat(32)}`, qy })).toEqual(refused);
      expect(verifyR1UserOpSignature(signature, userOpHash, { qx: `0x00${qx.slice(2)}`, qy })).toEqual(refused);
      expect(verifyR1UserOpSignature(signature, userOpHash, { qx: qx.slice(0, 64) as Hex, qy })).toEqual(refused);
      expect(verifyR1UserOpSignature(signature, userOpHash, { qx: BigInt(qx).toString() as Hex, qy })).toEqual(refused);
      expect(verifyR1UserOpSignature(signature, userOpHash, { qx: 'nope' as Hex, qy })).toEqual(refused);
      expect(verifyR1UserOpSignature(signature, userOpHash, { qx: root.key.qx, qy: backup.key.qy })).toEqual({
        valid: false,
        keyIndex: 0n,
        reason: 'the signature does not verify',
      });
    });
  });
});
