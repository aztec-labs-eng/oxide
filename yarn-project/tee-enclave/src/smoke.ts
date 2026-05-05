// End-to-end smoke check for the enclave RPC pipe. Brings up an in-process EnclaveSession on
// loopback TCP (kernel-picked port), points a RemoteTeeSigner at it, and asserts:
//   1. getAttestation returns user_data binding all keys (signing + encryption) to the bridge.
//   2. The encrypted-RPC round-trip works: a plaintext-on-wire dump shows opaque ciphertext.
// Run with: node yarn-project/tee-enclave/dest/smoke.js
import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import type { BridgeContext } from '@oxide/tee/types.js';

import * as assert from 'node:assert';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';

import { StubAttestationProvider, buildAttestationUserData } from './attestation.js';
import { RemoteTeeSigner, TcpTransport } from './remote_signer.js';
import { EnclaveSession, startRpcServer } from './rpc.js';

async function main(): Promise<void> {
  const bridgeContext: BridgeContext = {
    l1Portal: EthAddress.fromString('0x' + '11'.repeat(20)),
    l1ChainId: 31337n,
    l2Bridge: AztecAddress.fromField(new Fr(42n)),
    rollupVersion: 1n,
  };

  const session = await EnclaveSession.create(bridgeContext, new StubAttestationProvider());
  const server = startRpcServer(session, { host: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;

  try {
    const remote = new RemoteTeeSigner(new TcpTransport('127.0.0.1', port), bridgeContext);
    const attestation1 = await remote.getAttestation();
    const attestation2 = await remote.getAttestation();

    const expectedUserData = buildAttestationUserData(
      remote.publicKey,
      remote.ethAddress,
      attestation1.encryptionPublicKey,
      bridgeContext,
    );
    // The stub embeds user_data verbatim after a "STUB-ATTEST" prefix.
    const stubPrefix = Buffer.from('STUB-ATTEST');
    const embeddedUserData = attestation1.attestation.subarray(stubPrefix.length);

    assert.deepStrictEqual(attestation1, attestation2, 'getAttestation() must be idempotent');
    assert.ok(attestation1.attestation.subarray(0, stubPrefix.length).equals(stubPrefix), 'stub prefix');
    assert.ok(embeddedUserData.equals(expectedUserData), 'user_data must match expected hash');
    assert.strictEqual(attestation1.encryptionPublicKey.length, 32, 'X25519 pubkey is 32 bytes');

    // Verify the encryption pubkey was committed in user_data — RemoteTeeSigner already does
    // this on getAttestation, so we re-check by injecting a tampered pubkey into the cache and
    // calling verifyAttestation() again.
    const tampered = { ...attestation1, encryptionPublicKey: Buffer.alloc(32, 0xff) };
    const remoteForTamper = new RemoteTeeSigner(new TcpTransport('127.0.0.1', port), bridgeContext);
    (remoteForTamper as unknown as { cachedAttestation: typeof tampered }).cachedAttestation = tampered;
    let threw = false;
    try {
      remoteForTamper.verifyAttestation();
    } catch {
      threw = true;
    }
    assert.ok(threw, 'verifyAttestation must reject a tampered encryption pubkey');

    // Wire-inspection: route through a passthrough proxy that captures every frame, then issue
    // an encrypted call. We expect the request frame body to be a JSON envelope with method
    // "encrypted" + opaque base64 — no leaks of inner method names or params.
    const captured: { dir: 'c->e' | 'e->c'; body: string }[] = [];
    const proxy = net.createServer(client => {
      const upstream = net.createConnection(port, '127.0.0.1');
      client.on('data', chunk => {
        captured.push({ dir: 'c->e', body: chunk.subarray(4).toString('utf8') });
        upstream.write(chunk);
      });
      upstream.on('data', chunk => {
        captured.push({ dir: 'e->c', body: chunk.subarray(4).toString('utf8') });
        client.write(chunk);
      });
      client.on('close', () => upstream.end());
      upstream.on('close', () => client.end());
    });
    await new Promise<void>(r => proxy.listen({ host: '127.0.0.1', port: 0 }, () => r()));
    const proxyPort = (proxy.address() as AddressInfo).port;

    const proxied = new RemoteTeeSigner(new TcpTransport('127.0.0.1', proxyPort), bridgeContext);
    await proxied.getAttestation();
    // Trigger one encrypted call. signExitFinalization will fail Zod validation inside the
    // enclave (we passed empty params), but the wire encryption happens before that error,
    // which is exactly what we want to inspect.
    try {
      await proxied.signExitFinalization({} as never);
    } catch {
      // expected
    }
    proxy.close();

    const encryptedFrames = captured.filter(c => c.body.includes('"encrypted"'));
    assert.ok(encryptedFrames.length >= 1, 'at least one encrypted request frame on the wire');
    for (const f of captured) {
      // Either the plaintext getAttestation envelope (must not include token-op-y junk) or an
      // encrypted blob. Inner method names of the encrypted call must NOT appear anywhere.
      assert.ok(
        !f.body.includes('signExitFinalization'),
        `wire frame leaked inner method name: ${f.body.slice(0, 200)}`,
      );
    }

    console.log('smoke: ok');
  } finally {
    server.close();
  }
}

main().catch(err => {
  console.error('smoke FAILED:', err);
  process.exit(1);
});
