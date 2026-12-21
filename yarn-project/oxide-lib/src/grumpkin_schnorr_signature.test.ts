import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { Point } from '@aztec-labs/foundation/curves/grumpkin';

import { describe, expect, it } from '@jest/globals';

import { verifyGrumpkinPoseidonSignature } from './grumpkin_schnorr_signature.js';
import type { GrumpkinPoseidonSignature } from './types.js';

// The enclave runs the oxide-lib-tee original of this code against the @aztec-labs versions of oxide-lib-tee, and
// oxide-lib runs its copy against its own versions. The fixed values come from the enclave build. A failure means that
// the copy no longer computes what the enclave computes.
describe('verifyGrumpkinPoseidonSignature fixed vectors', () => {
  // Signed over MESSAGE with the private key 0x1234567890 and the nonce 0x9876543210.
  const PUBLIC_KEY = new Point(
    Fr.fromHexString('0x03ad532a49bd856798fdb23bcf15b6c2fdc976721f5cbbb9dc906220ba304556'),
    Fr.fromHexString('0x1987331edb570da4c4b5231447ef9f24acfbb180a4f4d1bfadd8ab8f755ba2df'),
  );
  const SIGNATURE: GrumpkinPoseidonSignature = {
    sLo: Fr.fromHexString('0x0000000000000000000000000000000038f3630a68784eb80ddfec1a1963265f'),
    sHi: Fr.fromHexString('0x00000000000000000000000000000000247321724ca4aec017ab0422dcfd5638'),
    eLo: Fr.fromHexString('0x00000000000000000000000000000000c318dce778d4972174c40f007590f7db'),
    eHi: Fr.fromHexString('0x000000000000000000000000000000001b86c2881bcf4ac8d9ebf2ec9ee06233'),
  };
  const MESSAGE = new Fr(0xbeefn);

  it('accepts the fixed signature', async () => {
    expect(await verifyGrumpkinPoseidonSignature(PUBLIC_KEY, SIGNATURE, MESSAGE)).toBe(true);
  });

  it('rejects the fixed signature over another message', async () => {
    expect(await verifyGrumpkinPoseidonSignature(PUBLIC_KEY, SIGNATURE, MESSAGE.add(Fr.ONE))).toBe(false);
  });
});
