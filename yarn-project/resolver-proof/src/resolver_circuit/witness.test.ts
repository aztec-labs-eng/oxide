import type { InputMap } from '@aztec/noir-noir_js';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import { secp256k1 } from '@oxide/resolver-lib/libsecp256k1.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';

import { describe, expect, it } from '@jest/globals';

import { buildResolutionNoirInput } from './noir_input.js';
import { generateWitness } from './witness.js';

const acvmBinaryPath = process.env.OXIDE_TEST_ACVM_BINARY_PATH;

function inputMap(): InputMap {
  const resolverPrivateKey = Buffer.alloc(32, 7);
  const userPrivateKey = Buffer.alloc(32, 9);
  return buildResolutionNoirInput({
    day: 20_000,
    nonce: 3,
    userPublicKey: Secp256k1Point.fromSec1(secp256k1.publicKeyCreate(userPrivateKey, false)),
    resolverPublicKey: Secp256k1Point.fromSec1(secp256k1.publicKeyCreate(resolverPrivateKey, false)),
    userL2Address: AztecAddress.fromStringUnsafe(`0x${'11'.repeat(32)}`),
    resolverPrivateKey,
  }) as InputMap;
}

describe('witness generation', () => {
  it('reports an unusable acvm binary rather than falling back to wasm', async () => {
    await expect(generateWitness(inputMap(), '/nonexistent/acvm')).rejects.toThrow('could not run acvm');
  });

  // No Noir release ships an acvm binary; the resolver-service image builds one, and CI caches that build.
  const itNative = acvmBinaryPath ? it : it.skip;
  itNative('solves natively to the same witness as wasm, byte for byte', async () => {
    const inputs = inputMap();
    const [wasm, native] = await Promise.all([generateWitness(inputs), generateWitness(inputs, acvmBinaryPath)]);
    expect(native.equals(wasm)).toBe(true);
  });
});
