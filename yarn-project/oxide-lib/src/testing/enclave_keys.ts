import { Buffer32 } from '@aztec-labs/foundation/buffer';

import type { UserData } from '../attestation/user_data.js';
import { encodeEnclaveKeys } from '../enclave_keys.js';
import { P256PublicKey } from '../encryption.js';

/**
 * A `user_data` key list for tests. The L1 signing key is a 48-byte LMS key whose identifier and root are copies of
 * the byte `x`. `(x, y)` is the secp256k1 note signing key and `(encX, encY)` is the P-256 encryption key. Each
 * coordinate is 32 copies of the given byte. The points are not on their curves.
 */
export function fillerUserData(x: number, y: number, encX: number, encY: number): UserData {
  const coord = (byte: number) => new Buffer32(Buffer.alloc(32, byte));
  const signing = { x: coord(x), y: coord(y) };
  return {
    keys: encodeEnclaveKeys({
      l1Signing: Buffer.concat([Buffer.from('0000000d00000007', 'hex'), Buffer.alloc(40, x)]),
      noteSigning: signing,
      encryption: P256PublicKey.fromCoordinates({ x: coord(encX), y: coord(encY) }),
    }),
  };
}
