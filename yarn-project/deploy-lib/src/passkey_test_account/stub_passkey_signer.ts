/**
 * Test-only stand-in for a passkey: a P-256 key held in memory that makes WebAuthn assertions with the layout the
 * refund circuits verify. It replaces the ceremony a browser or an authenticator does, in tests, scripts and load
 * tools.
 *
 * The private key stays in this process and is never held by an authenticator, so this signer gives none of the
 * protection a real passkey gives. Never use it with real funds.
 */
import { Fr } from '@aztec-labs/aztec.js/fields';
import { sha256 } from '@aztec-labs/foundation/crypto/sha256';

import {
  type PasskeyPublicKey,
  type WebAuthnAuth,
  computeWebAuthnChallenge,
} from '@oxide/enclave-lib/account_address.js';
import { type PasskeySigner } from '@oxide/oxide-lib/passkey_account.js';

import { p256 } from '@noble/curves/nist.js';

/** Fake relying party the stub signer pretends to be. Only the challenge binding is important to the circuits. */
const RP_ID = 'stub.passkey.test';
const ORIGIN = 'https://stub.passkey.test';
/** authenticatorData flags: user present (0x01) and user verified (0x04). The verifier requires both bits. */
const FLAGS_UP_UV = 0x05;

/**
 * A stub passkey for tests. It is not an authenticator: the P-256 private key is in memory, so anyone who reads the
 * process can sign with it. Never use it with real funds.
 */
export class StubPasskeySigner implements PasskeySigner {
  public readonly publicKey: PasskeyPublicKey;

  private constructor(
    private readonly privateKey: bigint,
    private signCount: number,
  ) {
    const uncompressed = Buffer.from(p256.getPublicKey(privateKey, false));
    this.publicKey = { x: uncompressed.subarray(1, 33), y: uncompressed.subarray(33, 65) };
  }

  /** A signer for a P-256 private scalar. `signCount` seeds the authenticator counter; it grows on every assertion. */
  static fromPrivateKey(privateKey: bigint, signCount = 0): StubPasskeySigner {
    return new StubPasskeySigner(privateKey, signCount);
  }

  /** A signer whose private scalar comes from `secret` and `label`, so repeated runs get the same passkey. */
  static fromSecret(secret: Fr, label = 'oxide:stub-passkey'): StubPasskeySigner {
    const digest = sha256(Buffer.concat([secret.toBuffer(), Buffer.from(label, 'utf8')]));
    const scalar = (BigInt(`0x${digest.toString('hex')}`) % (p256.CURVE.n - 1n)) + 1n;
    return new StubPasskeySigner(scalar, 0);
  }

  static random(): StubPasskeySigner {
    return new StubPasskeySigner(BigInt(`0x${Buffer.from(p256.utils.randomSecretKey()).toString('hex')}`), 0);
  }

  /** The P-256 private scalar, for callers that keep the key. */
  get privateScalar(): bigint {
    return this.privateKey;
  }

  sign(authMessage: Fr): Promise<WebAuthnAuth> {
    this.signCount += 1;
    return Promise.resolve(this.signAt(authMessage, this.signCount));
  }

  /** Deterministic assertion at a given authenticator counter. */
  signAt(authMessage: Fr, signCount: number): WebAuthnAuth {
    const challenge = computeWebAuthnChallenge(authMessage);
    const clientDataJSON = Buffer.from(
      `{"type":"webauthn.get","challenge":"${challenge}","origin":"${ORIGIN}","crossOrigin":false}`,
      'utf8',
    );
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(signCount);
    const authenticatorData = Buffer.concat([sha256(Buffer.from(RP_ID, 'utf8')), Buffer.from([FLAGS_UP_UV]), counter]);
    const signedDataHash = sha256(Buffer.concat([authenticatorData, sha256(clientDataJSON)]));
    const signature = p256.sign(signedDataHash, this.privateKey, { lowS: true });
    return {
      authenticatorData,
      clientDataJSON,
      signature: Buffer.concat([scalarBytes(signature.r), scalarBytes(signature.s)]),
    };
  }
}

function scalarBytes(value: bigint): Buffer {
  return Buffer.from(value.toString(16).padStart(64, '0'), 'hex');
}
