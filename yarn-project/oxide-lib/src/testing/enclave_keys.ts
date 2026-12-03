import { Buffer32 } from '@aztec-labs/foundation/buffer';

import type { UserData } from '../attestation/user_data.js';
import { encodeEnclaveKeys } from '../enclave_keys.js';
import { P256PublicKey } from '../encryption.js';

/**
 * A `user_data` key list for tests. One secp256k1 key `(x, y)` fills both signing roles, as in the enclave, and
 * `(encX, encY)` is the P-256 encryption key. Each coordinate is 32 copies of the given byte. The points are not on
 * their curves.
 */
export function fillerUserData(x: number, y: number, encX: number, encY: number): UserData {
  const coord = (byte: number) => new Buffer32(Buffer.alloc(32, byte));
  const signing = { x: coord(x), y: coord(y) };
  return {
    keys: encodeEnclaveKeys({
      l1Signing: signing,
      noteSigning: signing,
      encryption: P256PublicKey.fromCoordinates({ x: coord(encX), y: coord(encY) }),
    }),
  };
}
