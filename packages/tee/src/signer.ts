import { Buffer32 } from "@aztec/foundation/buffer";
import { Secp256k1Signer } from "@aztec/foundation/crypto/secp256k1-signer";
import type { EthAddress } from "@aztec/foundation/eth-address";

const DIGEST_BYTES = 32;
export const SIGNATURE_BYTES = 65;

// 65-byte (r || s || v) layout so the Phase 6 L1 `TeeRegistry` can `ECDSA.recover`
// directly without re-packing. Noir will not verify the signature, so there is no
// need to also expose the raw (pub_x, pub_y) coordinates the on-chain Aztec verifier
// would otherwise consume.
export class LocalSigner {
  readonly ethAddress: EthAddress;
  private readonly inner: Secp256k1Signer;

  constructor(privateKey: Buffer32) {
    this.inner = new Secp256k1Signer(privateKey);
    this.ethAddress = this.inner.address;
  }

  sign(digest: Buffer): Buffer {
    if (digest.length !== DIGEST_BYTES) {
      throw new Error(`digest must be ${DIGEST_BYTES} bytes, got ${digest.length}`);
    }
    const sig = this.inner.sign(Buffer32.fromBuffer(digest));
    return Buffer.concat([sig.r.toBuffer(), sig.s.toBuffer(), Buffer.from([sig.v])]);
  }

  static random(): LocalSigner {
    return new LocalSigner(Buffer32.random());
  }
}
