import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import { describe, expect, it } from '@jest/globals';

import { EncryptionPublicKey, generateEncryptionKeypair, openRequest, sealRequest } from './encryption.js';
import type { PortalDomain } from './types.js';

describe('encryption (HPKE P-384 + AES-256-GCM)', () => {
  it('round-trips request and response plaintexts', async () => {
    const enclave = await generateEncryptionKeypair();
    expect(enclave.publicKey.bytes.length).toBe(97);
    expect(enclave.publicKey.bytes[0]).toBe(0x04);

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
    // Flip a byte inside the ciphertext (past the 65-byte enc prefix).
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

  it('seals to a key that went through its byte encoding', async () => {
    const enclave = await generateEncryptionKeypair();
    const key = EncryptionPublicKey.fromBytes(Buffer.from(enclave.publicKey.bytes));
    expect(key.equals(enclave.publicKey)).toBe(true);
    const sealed = await sealRequest(key, Buffer.from('payload'));
    expect((await openRequest(enclave, sealed.wirePayload)).innerPlaintext.toString()).toBe('payload');
  });

  it('puts the 97-byte P-384 encapsulation first on the wire', async () => {
    const enclave = await generateEncryptionKeypair();
    const sealed = await sealRequest(enclave.publicKey, Buffer.from('payload'));
    expect(sealed.wirePayload[0]).toBe(0x04);
    // enc (97) + plaintext (7) + AES-256-GCM tag (16).
    expect(sealed.wirePayload.length).toBe(97 + 7 + 16);
  });

  it('fromBytes rejects wrong length or prefix', () => {
    expect(() => EncryptionPublicKey.fromBytes(Buffer.alloc(65))).toThrow(/97-byte/);
    const bad = Buffer.alloc(97);
    bad[0] = 0x02;
    expect(() => EncryptionPublicKey.fromBytes(bad)).toThrow(/prefix 0x04/);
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
