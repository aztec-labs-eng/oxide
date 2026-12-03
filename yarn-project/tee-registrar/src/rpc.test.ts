import { Buffer32 } from '@aztec-labs/foundation/buffer';

import type { AttestationData } from '@oxide/oxide-lib/attestation/attestation_data.js';
import { decodeRequest, encodeEncryptedResponse, encodeOkResponse } from '@oxide/oxide-lib/codec.js';
import { encodeEnclaveKeys, sameEnclaveKeys } from '@oxide/oxide-lib/enclave_keys.js';
import { openRequest } from '@oxide/oxide-lib/encryption.js';
import { generateEncryptionKeypair } from '@oxide/oxide-lib/encryption_native.js';
import { FrameReader, frame } from '@oxide/oxide-lib/framing.js';
import { P384PublicKey } from '@oxide/oxide-lib/p384.js';

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { fetchBootAttestation, probeSealedAttestation } from './rpc.js';

test('a newly sealed getAttestation proves possession of the attested encryption key', async () => {
  const keypair = await generateEncryptionKeypair();
  const attestation: AttestationData = {
    attestation: Buffer.from('test document'),
    userData: {
      keys: encodeEnclaveKeys({
        l1Signing: { x: new Buffer32(Buffer.alloc(32, 1)), y: new Buffer32(Buffer.alloc(32, 2)) },
        noteSigning: P384PublicKey.fromBytes(
          Buffer.from(
            'aa87ca22be8b05378eb1c71ef320ad746e1d3b628ba79b9859f741e082542a385502f25dbf55296c3a545e3872760ab73617de4a96262c6f5d9e98bf9292dc29f8f41dbd289a147ce9da3113b5f0b8c00a60b1ce1d7e819d7a431d7c90ea0e5f',
            'hex',
          ),
        ),
        encryption: keypair.publicKey,
      }),
    },
  };
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const request = await decodeRequest(new FrameReader().push(Buffer.concat(chunks))[0].toString());
      let response: string;
      if (request.kind === 'encrypted') {
        assert.equal(req.headers['x-oxide-tee'], '0xselected');
        const opened = await openRequest(keypair, request.payload);
        const inner = await decodeRequest(opened.innerPlaintext.toString());
        assert.equal(inner.kind, 'plaintext');
        if (inner.kind === 'plaintext') assert.equal(inner.method, 'getAttestation');
        response = encodeEncryptedResponse(await opened.sealResponse(Buffer.from(encodeOkResponse(attestation))));
      } else {
        assert.equal(request.method, 'getAttestation');
        response = encodeOkResponse(attestation);
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(frame(response));
    } catch (error) {
      res.writeHead(500);
      res.end(String(error));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing server address');
    const url = `http://127.0.0.1:${address.port}/rpc`;
    const fetched = await fetchBootAttestation(url);
    await probeSealedAttestation(url, fetched, '0xselected');
    assert.ok(sameEnclaveKeys(fetched.userData.keys, attestation.userData.keys));
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  }
});
