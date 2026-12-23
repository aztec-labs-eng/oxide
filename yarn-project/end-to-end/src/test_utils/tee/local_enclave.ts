import { Buffer32 } from '@aztec-labs/foundation/buffer';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import { PinnedEnclave } from '@oxide/oxide-client/pinned_enclave.js';
import type { AttestationData } from '@oxide/oxide-lib/attestation/attestation_data.js';
import { ethAddressFromSecpPublicKey } from '@oxide/oxide-lib/attestation/user_data.js';
import { P256PublicKey } from '@oxide/oxide-lib/encryption.js';
import { FrameReader, frame } from '@oxide/oxide-lib/framing.js';
import type { EnclaveIdentity, PortalDomain, SecpPublicKey } from '@oxide/oxide-lib/types.js';
import { EnclaveSession, processFrame } from '@oxide/tee-enclave/rpc.js';
import { SignatureBudget } from '@oxide/tee-enclave/signature_budget.js';
import { createEnclaveKeyMaterial } from '@oxide/tee-enclave/worker_data.js';

/** The tests wait as long as a request takes. */
const TIMEOUTS = { attestationMs: 10 * 60_000, operationMs: 10 * 60_000 };

/**
 * The keys of an in-process enclave, held by the request handler of `@oxide/tee-enclave`. Clients reach it only through
 * the sealed JSON frames that a real enclave receives. Thus the client and the enclave can use different
 * `@aztec-labs/*` versions, as in production.
 */
export class LocalEnclaveKeys implements EnclaveIdentity {
  private constructor(
    private readonly session: EnclaveSession,
    readonly attestation: AttestationData,
  ) {}

  static async random(): Promise<LocalEnclaveKeys> {
    // The tests make their own attestation when they register the keys, so the enclave attests to nothing.
    const material = await createEnclaveKeyMaterial({ attest: () => Promise.resolve(Buffer.alloc(0)) });
    const { userData } = material.attestation;
    const toClient = (value: { toBuffer(): Buffer }) => Buffer32.fromBuffer(value.toBuffer());
    return new LocalEnclaveKeys(new EnclaveSession(material, SignatureBudget.create()), {
      attestation: material.attestation.attestation,
      userData: {
        publicKeyX: toClient(userData.publicKeyX),
        publicKeyY: toClient(userData.publicKeyY),
        encPubKeyX: toClient(userData.encPubKeyX),
        encPubKeyY: toClient(userData.encPubKeyY),
      },
    });
  }

  get publicKey(): SecpPublicKey {
    return { x: this.attestation.userData.publicKeyX, y: this.attestation.userData.publicKeyY };
  }

  get ethAddress(): EthAddress {
    return ethAddressFromSecpPublicKey(this.publicKey);
  }

  get encryptionPublicKey(): P256PublicKey {
    return P256PublicKey.fromCoordinates({
      x: this.attestation.userData.encPubKeyX,
      y: this.attestation.userData.encPubKeyY,
    });
  }

  /** A client of this enclave for the portal of `portalDomain`, which registered the keys at `registrationLeafIndex`. */
  link(portalDomain: PortalDomain, registrationLeafIndex: bigint): LocalEnclave {
    return new LocalEnclave(this, portalDomain, registrationLeafIndex);
  }

  /** Answers a framed request as the enclave's vsock server does. */
  readonly fetch: typeof fetch = async (_url, init) => {
    const [payload] = new FrameReader().push(Buffer.from(init!.body as ArrayBuffer));
    return new Response(new Uint8Array(frame(await processFrame(this.session, payload))));
  };
}

/** An in-process enclave registered on a `TeeRegistry`: the test counterpart of a `PinnedEnclave` in a fleet. */
export class LocalEnclave extends PinnedEnclave {
  constructor(
    readonly keys: LocalEnclaveKeys,
    portalDomain: PortalDomain,
    registrationLeafIndex: bigint,
  ) {
    super('local://enclave', keys.attestation, TIMEOUTS, portalDomain, registrationLeafIndex, keys.fetch);
  }
}
