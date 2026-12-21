import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import { describe, expect, it } from '@jest/globals';
import { KEM_MLKEM1024_P384 as NOBLE_MLKEM1024_P384 } from '@panva/hpke-noble';
import * as HPKE from 'hpke';
import { randomBytes } from 'node:crypto';

import {
  type EnclaveEncryptionKeypair,
  EncryptionPublicKey,
  generateEncryptionKeypair,
  openRequest,
  sealRequest,
} from './encryption.js';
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

// The enclave runs the oxide-lib-tee original of this code against the @aztec-labs versions of oxide-lib-tee, and
// oxide-lib runs its copy against its own versions. The fixed values come from the enclave build. A failure means that
// the copy no longer computes what the enclave computes.
describe('encryption fixed vectors', () => {
  const suite = new HPKE.CipherSuite(HPKE.KEM_MLKEM1024_P384, HPKE.KDF_HKDF_SHA384, HPKE.AEAD_AES_256_GCM);

  // A test key, not a secret: the keypair derives from 32 bytes of 0x11.
  async function fixedKeypair(): Promise<EnclaveEncryptionKeypair> {
    const keypair = await suite.DeriveKeyPair(Buffer.alloc(32, 0x11), false);
    const publicKey = EncryptionPublicKey.fromBuffer(await suite.SerializePublicKey(keypair.publicKey));
    return { publicKey, privateKey: keypair.privateKey as CryptoKey };
  }

  it('hashes the fixed public key', async () => {
    expect((await fixedKeypair()).publicKey.hash().toString()).toBe(
      '0xd10f72abe011d148ab228bd31fc0d205acc4bf5acc47a4551bca0bb1f5cdb616',
    );
  });

  it('opens a fixed request sealed under a disclosed domain and seals the fixed response', async () => {
    const domain: PortalDomain = {
      l1Portal: EthAddress.fromString('0x1111111111111111111111111111111111111111'),
      l2Token: AztecAddress.fromStringUnsafe('0x132b613ca77c394cadf3e3af8913a5c43cf83a2bba2ca3c9aaa484c336b5cba9'),
      teeRegistry: EthAddress.fromString('0x2222222222222222222222222222222222222222'),
      l1ChainId: 1n,
      rollupVersion: 7n,
    };
    const wirePayload = Buffer.from(
      '2b8d2921d2a1ace579fa7a278765fc7ea323368d9fef4f079513a82d675039cf53bf99ff01fde6fc4f6bb17a3ef50c4e670429f36f2bd02a19a7ecf23bee495f7409a172c1e75d2ce98d215e2e26a482ff3480992f28710246e02e2dcebd6e64de1838d7c06c228385732abfa58ecc679d644432e892640149dcbe9b2772639be298d5c205ea4ca2b9ff63e3f00dc6a72b085325c07b382350085b35de14a939c327b5b6d036f5e90271b69b1910498a3effd2dc1539540dc4460d43971e7230e91fc8c9603e6e5c989d88b3d659a02f9facbf352baa37d0e71080c9902099974e06ea304bdb752aeb1e9be994becfa783c20a3d59014bd953270c12bad3851adc2a28dd946f7c404f978604ba5feebb410683706cd0d05910a06c81b462c16d2fed9f83266d22aa8576090164cbe80139a2e45756d6329c5a431a5e8d15097b6feb5108091fd5bc852055ad1a67f31f1549b5a39d4543be3e2193adaa3e5330ab3e19dbc339784b540700d89044fed579d0ab2f79a2fb1b6a3623a54082ccd6a6f475a2de34055f85a0b6e8cd25be35a3501eb049e3d762908140613672a37598bb0e5c95a457e36a12ed6c71946586fc46645bc0ea8a4e608fb96b5cc9144dfce2abe62eadf46e4f6f611b106c8f934624717b729ea1d803f0fd98920d2f39c1c3117854991818cf7de29030bbeaf2e36081e481a27882c9a506428d2329ea6e37906974076a28e8c3b0d7de2edcd288b571bee980e8e5364a8aa43ed4a4b82fb5869240f43d55662d0faf471df35c7d8fcb74f9172e4678216bd22cf16e964dfd151dec775e57776eb4d34a8d344ca407c38b3c3b7636801608c092610b14f1fddd4eda0dd4a8b3ed20f82048af816b0963f427e4a497eea95b5f0926495bab428e7e5bb77e9d3562d199b93bf383dbf11a3a6b7cc442c37dea3a3ff968f5281240378c4af0196711147fd85225f708aa94e77b99d874c95039fab9d379ce199e1bee3255d79b98a70665464f82bdff91cc9696e674efd3e342ca1f9d204134879c256d88ff74e5dbf9e388613c8f420af537656189119d704960ac9ea06edcec1b55122e53ad3938e0aba3362a93ad7370a85010cbeed3aa8df20846d2e3d029de07bbd2012c0c3ecb6b7165b66bdbcf16cea2211e69f32139860016f3c6d9bf4c5c6bc3aef63524ab88d42aca7223bbf109ffedec98c1a9435d6f2a93444386d39dbf0e069daabe27430ebfeb587695a092e6562e0903bfe81dd4f23f5ac151839bb434003fee140b97e0d3385ced1d4b7dec6b17167cb9d670d2c2d361ea27b6acf707e1343c57cd8cf10257a6f52d5ec55ba849a7a57555a03cf6fd47471e3bdb46d9fe0f998fa4f2daa30f7dd079e978e570eaaf1c690374b252e0fb762660c90262b7803f8218fb203d7d689b5623a3b985b0d6c41354d2cc911622aae27713b60012377b2d121059fb29ed1bc332a13f3b1ddef6c5fd13e96ac4d5536ffbef3c777cdae6535b76757f07a08c5a4aebbc86833c5d59ef736f0a496cbb08bcb4d74904f2082b865391706958c0cc19ac129827ef60dcfa52b22f7712b8a41d8df4ad6219f55fbed374b0e61ef03e4524c3047ba4dd29537af049f4fb11636a97c2c53901f8a3e2aa92574b8cc9a0b1ca502509ef39443035eaf87d34c838eebefc909214e6bf3aa63e633de215618e076d51a7dd11366675b36a8f8ea299b07a5c0cff5b767b776c4dc81f59fae0d935a4855efd235ed0805488e493f7997ae40ce8c87bfe0b2c6be99aa66e66e466da114b211e72dc803dad3b8197eceef1a79bbc2fb450ada931485f384481c4c2e3eb15d2f980c0ba4cfd101d5727555babb69da1946594a155f77d8be2b069cfbe50288f481fe041af6ddf2d961a6d485ba63c5d6a73940cbcf3943669101ff30d771ffc41c282c4558723f4369d227e65f6b61780df99f29ede950c2a9f5036ac819966ddfffbfb268076f5773af633749f4b8c97e4462c88b70835149fa6072c4f0ddb9f796e27a76421f82bf85f8740a3d667be842256c2f8479b63e3afb013f4eb19a640d14828f9b59011cfb9f885193e6298cb54530d6d2ecfa6fda58c11584d0db7b9104626bafe52b1fb5ec97cbda139ccf9fba455b1dce9cb73c44de0c2fa75d4b84189828400d4fe763db13c1b328ffb7ce0d2e73c5c4c3d09639b89e8bd52d4adb051134b9db0ea0406836b540759042b9a90bd6445a6070d65fcc825b2fc7f798ada4fd41f09d694eb43159a115ac0e2f918c64708ec01d06f0d0cf0b626ec92cf72154943d64eda1b941de6952b6a5b78aa3ecd0d9a84450c9ed75d6c9670bf9c79e175b72b2dac574259010c0b9a0cddb165cdae15953251df3474132299f8bec5687a40',
      'hex',
    );
    const opened = await openRequest(await fixedKeypair(), wirePayload, domain);
    expect(opened.innerPlaintext.toString()).toBe('fixed request');
    const response = await opened.sealResponse(Buffer.from('fixed response'));
    expect(response.toString('hex')).toBe('431dd1c355fe8a6c00e8558fdb8a830b02c82c9455299e8f6bf0540d1f90');
  });
});
