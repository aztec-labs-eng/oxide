import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import { describe, expect, it } from '@jest/globals';
import { createECDH } from 'node:crypto';

import {
  type EnclaveEncryptionKeypair,
  P256PublicKey,
  generateEncryptionKeypair,
  openRequest,
  sealRequest,
} from './encryption.js';
import type { PortalDomain } from './types.js';

describe('encryption (HPKE P-256 + AES-128-GCM)', () => {
  it('round-trips request and response plaintexts', async () => {
    const enclave = await generateEncryptionKeypair();
    expect(enclave.publicKey.x.toBuffer().length).toBe(32);
    expect(enclave.publicKey.y.toBuffer().length).toBe(32);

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

  it('round-trips through toSec1Uncompressed / fromSec1Uncompressed', () => {
    const key = P256PublicKey.fromCoordinates({
      x: Buffer32.fromBuffer(Buffer.alloc(32, 0xa1)),
      y: Buffer32.fromBuffer(Buffer.alloc(32, 0xb2)),
    });
    const sec1 = key.toSec1Uncompressed();
    expect(sec1.length).toBe(65);
    expect(sec1[0]).toBe(0x04);
    const split = P256PublicKey.fromSec1Uncompressed(sec1);
    expect(split.x.toBuffer()).toEqual(key.x.toBuffer());
    expect(split.y.toBuffer()).toEqual(key.y.toBuffer());
  });

  it('fromSec1Uncompressed rejects wrong length or prefix', () => {
    expect(() => P256PublicKey.fromSec1Uncompressed(Buffer.alloc(32))).toThrow(/65-byte/);
    const bad = Buffer.alloc(65);
    bad[0] = 0x02;
    expect(() => P256PublicKey.fromSec1Uncompressed(bad)).toThrow(/prefix 0x04/);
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

// The enclave runs the oxide-lib-tee original of this code against the @aztec-labs versions of oxide-lib-tee, and
// oxide-lib runs its copy against its own versions. The fixed values come from the enclave build. A failure means that
// the copy no longer computes what the enclave computes.
describe('encryption fixed vectors', () => {
  // A test key, not a secret: the private scalar is 32 bytes of 0x11.
  const PRIVATE_KEY = Buffer.alloc(32, 0x11);

  async function fixedKeypair(): Promise<EnclaveEncryptionKeypair> {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(PRIVATE_KEY);
    const publicKey = P256PublicKey.fromSec1Uncompressed(ecdh.getPublicKey());
    const jwk = {
      kty: 'EC',
      crv: 'P-256',
      d: PRIVATE_KEY.toString('base64url'),
      x: publicKey.x.toBuffer().toString('base64url'),
      y: publicKey.y.toBuffer().toString('base64url'),
    };
    const privateKey = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, [
      'deriveBits',
    ]);
    return { publicKey, privateKey };
  }

  it('opens a fixed request sealed under a disclosed domain and seals the fixed response', async () => {
    const domain: PortalDomain = {
      l1Portal: EthAddress.fromString('0x1111111111111111111111111111111111111111'),
      l2Token: AztecAddress.fromStringUnsafe('0x132b613ca77c394cadf3e3af8913a5c43cf83a2bba2ca3c9aaa484c336b5cba9'),
      teeRegistry: EthAddress.fromString('0x2222222222222222222222222222222222222222'),
      l1ChainId: 1n,
      rollupVersion: 7n,
    };
    const wirePayload = Buffer.from(
      '04bf7806f5333075e5a3031b7ec78b866a2a12671e5952b9e7adeaaf427dcadd0b40f3bb09a9dd0c5474bdc879faa95c75a34cda80976c31323526f271ff3da5d4c088b50c8ef157a8a98f738927a9839239448bb88b1ab5b996dd4507a8',
      'hex',
    );
    const opened = await openRequest(await fixedKeypair(), wirePayload, domain);
    expect(opened.innerPlaintext.toString()).toBe('fixed request');
    const response = await opened.sealResponse(Buffer.from('fixed response'));
    expect(response.toString('hex')).toBe('893fabdb79c698bfc2965cc74a98f90aac822ea0fda41abfe4c6217086b4');
  });
});
