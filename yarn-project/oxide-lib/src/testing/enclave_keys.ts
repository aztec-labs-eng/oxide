import { Buffer32 } from '@aztec-labs/foundation/buffer';

import type { UserData } from '../attestation/user_data.js';
import { encodeEnclaveKeys } from '../enclave_keys.js';
import { EncryptionPublicKey } from '../encryption.js';
import { P384PublicKey } from '../p384.js';

/**
 * A `user_data` key list for tests. `(x, y)` is the secp256k1 L1 signing key, and `(encX, encY)` fill the X and Y of
 * the P-384 point of the MLKEM1024-P384 encryption key, after a zero ML-KEM key. Each coordinate is copies of the given byte, so those points are not on their curves. The
 * note signing key is the P-384 generator, because the key decoder checks that it is on the curve.
 */
export function fillerUserData(x: number, y: number, encX: number, encY: number): UserData {
  const coord = (byte: number) => new Buffer32(Buffer.alloc(32, byte));
  const signing = { x: coord(x), y: coord(y) };
  return {
    keys: encodeEnclaveKeys({
      l1Signing: signing,
      noteSigning: P384PublicKey.fromBytes(
        Buffer.from(
          'aa87ca22be8b05378eb1c71ef320ad746e1d3b628ba79b9859f741e082542a385502f25dbf55296c3a545e3872760ab73617de4a96262c6f5d9e98bf9292dc29f8f41dbd289a147ce9da3113b5f0b8c00a60b1ce1d7e819d7a431d7c90ea0e5f',
          'hex',
        ),
      ),
      encryption: EncryptionPublicKey.fromBytes(
        Buffer.concat([Buffer.alloc(1568), Buffer.from([0x04]), Buffer.alloc(48, encX), Buffer.alloc(48, encY)]),
      ),
    }),
  };
}
