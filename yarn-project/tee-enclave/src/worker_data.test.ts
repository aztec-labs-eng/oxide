import { decodeEnclaveKeys } from '@oxide/oxide-lib-tee/enclave_keys.js';
import { sealRequest } from '@oxide/oxide-lib-tee/encryption.js';

import { describe, expect, it } from '@jest/globals';

import { LmsPrivateKey } from './lms_signer.js';
import { EnclaveSession } from './rpc.js';
import { SignatureBudget } from './signature_budget.js';
import { createEnclaveKeyMaterial, fromWorkerData, toWorkerData } from './worker_data.js';

const STUB_ATTESTATION_PROVIDER = {
  attest: (userData: Buffer) => Promise.resolve(Buffer.concat([Buffer.from('stub-attestation:'), userData])),
};

describe('enclave key material worker round trip', () => {
  // `workerData` crosses thread boundaries via the structured clone algorithm; `structuredClone`
  // applies the same one, so this covers what workers actually receive.
  it('survives the workerData structured clone', async () => {
    const material = await createEnclaveKeyMaterial(STUB_ATTESTATION_PROVIDER, LmsPrivateKey.forTesting(4));
    const { material: cloned } = fromWorkerData(
      structuredClone(toWorkerData(material, material.lmsKey.createBudget(10))),
    );

    expect(cloned.signingKey.toString()).toBe(material.signingKey.toString());
    expect(cloned.attestation.attestation.equals(material.attestation.attestation)).toBe(true);
    expect(cloned.attestation.userData).toEqual(material.attestation.userData);
    expect(cloned.encryptionKeypair.publicKey).toEqual(material.encryptionKeypair.publicKey);
  });

  it('opens requests sealed to the original public key with the cloned CryptoKey, and seals readable responses', async () => {
    const material = await createEnclaveKeyMaterial(STUB_ATTESTATION_PROVIDER, LmsPrivateKey.forTesting(4));
    const workerData = structuredClone(toWorkerData(material, material.lmsKey.createBudget(10)));
    const { material: cloned, budget } = fromWorkerData(workerData);
    const session = new EnclaveSession(cloned, budget);

    const sealed = await sealRequest(material.encryptionKeypair.publicKey, Buffer.from('ping'));
    const opened = await session.openEncryptedPayload(sealed.wirePayload, undefined);
    expect(opened.innerPlaintext.toString('utf8')).toBe('ping');

    const response = await opened.sealResponse(Buffer.from('pong'));
    expect((await sealed.openResponse(response)).toString('utf8')).toBe('pong');
  });

  it('commits to the LMS key and gives every clone the counter of that key', async () => {
    const material = await createEnclaveKeyMaterial(STUB_ATTESTATION_PROVIDER, LmsPrivateKey.forTesting(4));
    expect(decodeEnclaveKeys(material.attestation.userData.keys).l1Signing).toEqual(material.lmsKey.encodedPublicKey);

    const budget = material.lmsKey.createBudget(10);
    const workerData = toWorkerData(material, budget);
    const first = fromWorkerData(structuredClone(workerData));
    const second = fromWorkerData(structuredClone(workerData));
    expect(budget.consume()).toBe(0);
    expect(first.budget.consume()).toBe(1);
    expect(second.budget.consume()).toBe(2);
    expect(first.material.lmsKey.ownsBudget(first.budget)).toBe(true);
  });

  it('refuses a budget that does not count on the LMS key', async () => {
    const material = await createEnclaveKeyMaterial(STUB_ATTESTATION_PROVIDER, LmsPrivateKey.forTesting(4));
    expect(() => toWorkerData(material, new SignatureBudget(10))).toThrow('must count on the LMS key counter');
  });
});
