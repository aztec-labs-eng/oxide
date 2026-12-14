import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import { describe, expect, it } from '@jest/globals';
import { KEM_MLKEM1024_P384 as NOBLE_MLKEM1024_P384 } from '@panva/hpke-noble';
import * as HPKE from 'hpke';
import { randomBytes } from 'node:crypto';

import { EncryptionPublicKey, generateEncryptionKeypair, openRequest, sealRequest } from './encryption.js';
import type { PortalDomain } from './types.js';

describe('encryption (HPKE MLKEM1024-P384 + AES-256-GCM)', () => {
  it('round-trips request and response plaintexts', async () => {
    const enclave = await generateEncryptionKeypair();
    expect(enclave.publicKey.toBuffer().length).toBe(1665);

    const requestPlaintext = Buffer.from('hello enclave', 'utf8');
    const responsePlaintext = Buffer.from('hello client', 'utf8');

    const sealed = await sealRequest(enclave.publicKey, requestPlaintext);
    const opened = await openRequest(enclave, sealed.wirePayload);
    expect(Buffer.from(opened.innerPlaintext)).toEqual(requestPlaintext);

    const responseCiphertext = await opened.sealResponse(responsePlaintext);
    const decrypted = await sealed.openResponse(responseCiphertext);
    expect(Buffer.from(decrypted)).toEqual(responsePlaintext);
  });

  it('fails to open a ciphertext that was tampered with', async () => {
    const enclave = await generateEncryptionKeypair();
    const sealed = await sealRequest(enclave.publicKey, Buffer.from('payload'));
    const tampered = Buffer.from(sealed.wirePayload);
    // Flip a byte inside the ciphertext (past the 1665-byte enc prefix).
    tampered[tampered.length - 1] ^= 0x01;
    await expect(openRequest(enclave, tampered)).rejects.toThrow();
  });

  it('round-trips a request sealed under a disclosed domain', async () => {
    const enclave = await generateEncryptionKeypair();
    const domain = await randomPortalDomain();
    const plaintext = Buffer.from('disclosed payload');
    const sealed = await sealRequest(enclave.publicKey, plaintext, domain);
    const opened = await openRequest(enclave, sealed.wirePayload, domain);
    expect(Buffer.from(opened.innerPlaintext)).toEqual(plaintext);
  });

  it('fails to open when the disclosed domain is stripped', async () => {
    const enclave = await generateEncryptionKeypair();
    const domain = await randomPortalDomain();
    const sealed = await sealRequest(enclave.publicKey, Buffer.from('payload'), domain);
    await expect(openRequest(enclave, sealed.wirePayload)).rejects.toThrow();
  });

  it('fails to open when a disclosed domain is injected', async () => {
    const enclave = await generateEncryptionKeypair();
    const sealed = await sealRequest(enclave.publicKey, Buffer.from('payload'));
    await expect(openRequest(enclave, sealed.wirePayload, await randomPortalDomain())).rejects.toThrow();
  });

  it('fails to open when the disclosed domain names another portal than the sealed one', async () => {
    const enclave = await generateEncryptionKeypair();
    const domain = await randomPortalDomain();
    const sealed = await sealRequest(enclave.publicKey, Buffer.from('payload'), domain);
    const swapped = { ...domain, l1Portal: EthAddress.random() };
    await expect(openRequest(enclave, sealed.wirePayload, swapped)).rejects.toThrow();
  });

  it('fails to open when the disclosed domain names another L2 token than the sealed one', async () => {
    const enclave = await generateEncryptionKeypair();
    const domain = await randomPortalDomain();
    const sealed = await sealRequest(enclave.publicKey, Buffer.from('payload'), domain);
    const swapped = { ...domain, l2Token: await AztecAddress.random() };
    await expect(openRequest(enclave, sealed.wirePayload, swapped)).rejects.toThrow();
  });

  it('fails to open when the disclosed domain names another TeeRegistry than the sealed one', async () => {
    const enclave = await generateEncryptionKeypair();
    const domain = await randomPortalDomain();
    const sealed = await sealRequest(enclave.publicKey, Buffer.from('payload'), domain);
    const swapped = { ...domain, teeRegistry: EthAddress.random() };
    await expect(openRequest(enclave, sealed.wirePayload, swapped)).rejects.toThrow();
  });

  it('fails to open when the disclosed domain names another chain or rollup version than the sealed one', async () => {
    const enclave = await generateEncryptionKeypair();
    const domain = await randomPortalDomain();
    const sealed = await sealRequest(enclave.publicKey, Buffer.from('payload'), domain);
    await expect(
      openRequest(enclave, sealed.wirePayload, { ...domain, l1ChainId: domain.l1ChainId + 1n }),
    ).rejects.toThrow();
    await expect(
      openRequest(enclave, sealed.wirePayload, { ...domain, rollupVersion: domain.rollupVersion + 1n }),
    ).rejects.toThrow();
  });

  it('round-trips a key through its hex encoding', async () => {
    const { publicKey } = await generateEncryptionKeypair();
    expect(EncryptionPublicKey.fromString(publicKey.toString()).equals(publicKey)).toBe(true);
  });

  it('rejects a key of the wrong length', () => {
    expect(() => EncryptionPublicKey.fromBuffer(Buffer.alloc(65))).toThrow(/1665 bytes/);
  });

  it('rejects hex with an unpaired last digit', async () => {
    const { publicKey } = await generateEncryptionKeypair();
    const hex = `${publicKey.toString()}0`;
    expect(() => EncryptionPublicKey.fromString(hex)).toThrow(/3330 hex digits, got 3331/);
    expect(() => EncryptionPublicKey.schema.parse(hex)).toThrow(/3330 hex digits, got 3331/);
  });

  async function randomPortalDomain(): Promise<PortalDomain> {
    return {
      l1Portal: EthAddress.random(),
      l2Token: await AztecAddress.random(),
      teeRegistry: EthAddress.random(),
      l1ChainId: 31337n,
      rollupVersion: 1n,
    };
  }
});

// The enclave uses the runtime's native MLKEM1024-P384 and clients use @noble/post-quantum, so both must implement the
// same KEM.
describe('native and @noble/post-quantum MLKEM1024-P384', () => {
  const native = new HPKE.CipherSuite(HPKE.KEM_MLKEM1024_P384, HPKE.KDF_HKDF_SHA384, HPKE.AEAD_AES_256_GCM);
  const noble = new HPKE.CipherSuite(NOBLE_MLKEM1024_P384, HPKE.KDF_HKDF_SHA384, HPKE.AEAD_AES_256_GCM);
  const label = new TextEncoder().encode('cross-check');

  it('derive the same public key from the same seed', async () => {
    for (let i = 0; i < 4; i++) {
      const ikm = randomBytes(32);
      const fromNative = await native.SerializePublicKey((await native.DeriveKeyPair(ikm, false)).publicKey);
      const fromNoble = await noble.SerializePublicKey((await noble.DeriveKeyPair(ikm, false)).publicKey);
      expect(Buffer.from(fromNative)).toEqual(Buffer.from(fromNoble));
    }
  });

  it('agree on the secret of a @noble/post-quantum encapsulation', async () => {
    const enclave = await generateEncryptionKeypair();
    for (let i = 0; i < 4; i++) {
      const { encapsulatedSecret, ctx } = await noble.SetupSender(
        await noble.DeserializePublicKey(enclave.publicKey.toBuffer()),
      );
      const recipient = await native.SetupRecipient(enclave.privateKey, encapsulatedSecret);
      expect(Buffer.from(await recipient.Export(label, 32))).toEqual(Buffer.from(await ctx.Export(label, 32)));
    }
  });

  it('derive the same secret from a changed ML-KEM ciphertext', async () => {
    const ikm = randomBytes(32);
    const nativeKeys = await native.DeriveKeyPair(ikm, false);
    const nobleKeys = await noble.DeriveKeyPair(ikm, false);
    const { encapsulatedSecret } = await noble.SetupSender(nobleKeys.publicKey);
    const changed = Uint8Array.from(encapsulatedSecret);
    changed[0] ^= 1;
    // ML-KEM rejects a changed ciphertext implicitly: both sides derive the same pseudorandom secret.
    for (const enc of [encapsulatedSecret, changed]) {
      const fromNative = await (await native.SetupRecipient(nativeKeys.privateKey, enc)).Export(label, 32);
      const fromNoble = await (await noble.SetupRecipient(nobleKeys.privateKey, enc)).Export(label, 32);
      expect(Buffer.from(fromNative)).toEqual(Buffer.from(fromNoble));
    }
  });
});
