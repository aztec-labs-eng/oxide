import { Buffer32 } from '@aztec-labs/foundation/buffer';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import { BlsPublicKey, blsSign } from '@oxide/oxide-lib-tee/bls.js';

import { bls12_381 as bls12381 } from '@noble/curves/bls12-381';

/** Make a random BLS12-381 secret key: a scalar in `[1, r)`, as 32 big-endian bytes. */
export function randomBlsSecretKey(): Buffer32 {
  return Buffer32.fromBuffer(Buffer.from(bls12381.utils.randomSecretKey()));
}

/**
 * BLS12-381 min-sig signer. The signature is in G1 and the public key is in G2.
 *
 * SPIKE CAVEAT: this signer uses `@noble/curves`, which is pure JavaScript and does not promise constant time. The
 * secp256k1 signer that this replaces used libsecp256k1 to resist side channels. A production signer needs a native
 * min-sig binding, for example a small N-API addon over `blst` (`blst_hash_to_g1` and `blst_sign_pk_in_g2`).
 * `@chainsafe/blst` exposes only the min-pk form (signature in G2), which costs more gas on L1.
 */
export class BlsSigner {
  public readonly publicKey: BlsPublicKey;
  public readonly address: EthAddress;

  constructor(private readonly secretKey: Buffer32) {
    this.publicKey = BlsPublicKey.fromSecretKey(secretKey.toBuffer());
    this.address = this.publicKey.toEthAddress();
  }

  /** Sign a 32-byte message. Returns the uncompressed 96-byte G1 signature. */
  sign(message: Buffer32): Buffer {
    return blsSign(this.secretKey.toBuffer(), message.toBuffer());
  }

  static random(): BlsSigner {
    return new BlsSigner(randomBlsSecretKey());
  }
}
