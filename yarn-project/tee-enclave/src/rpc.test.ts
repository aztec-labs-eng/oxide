import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import { encodeEncryptedRequest, encodeRequest } from '@oxide/oxide-lib/codec.js';
import { sealRequest } from '@oxide/oxide-lib/encryption.js';
import { FrameReader, MAX_MESSAGE_SIZE, frame } from '@oxide/oxide-lib/framing.js';
import { PortalAddresses, type WithdrawalFinalizationInput } from '@oxide/oxide-lib/types.js';

import { afterEach, describe, expect, it } from '@jest/globals';
import * as net from 'node:net';

import { type EnclaveDispatcher, EnclaveSession, processFrame, startRpcServer } from './rpc.js';
import { SignatureBudget } from './signature_budget.js';
import { createEnclaveKeyMaterial } from './worker_data.js';

// Round-trips one request frame through a real loopback server and returns the parsed response.
function roundTrip(port: number, request: Buffer): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const reader = new FrameReader();
    const client = net.connect(port, '127.0.0.1', () => client.write(frame(request)));
    client.on('data', chunk => {
      const frames = reader.push(chunk);
      if (frames.length > 0) {
        client.end();
        resolve(JSON.parse(frames[0]!.toString('utf8')));
      }
    });
    client.on('error', reject);
  });
}

describe('startRpcServer framing robustness', () => {
  let server: net.Server | undefined;

  afterEach(() => {
    server?.close();
    server = undefined;
  });

  async function listen(dispatcher: EnclaveDispatcher): Promise<number> {
    server = startRpcServer(payload => processFrame(dispatcher, payload), { port: 0, host: '127.0.0.1' });
    await new Promise<void>(resolve => server!.once('listening', resolve));
    return (server!.address() as net.AddressInfo).port;
  }

  it('replies with a short error instead of crashing when the response overflows the frame cap', async () => {
    // A result just over MAX_MESSAGE_SIZE overflows the cap, so `frame(response)` throws inside `handleFrame`.
    const oversized = 'x'.repeat(MAX_MESSAGE_SIZE + 1024);
    const dispatcher: EnclaveDispatcher = {
      isPlaintextAllowed: () => true,
      handle: () => Promise.resolve(oversized),
      openEncryptedPayload: () => Promise.reject(new Error('unused')),
    };
    const port = await listen(dispatcher);
    const res = await roundTrip(port, Buffer.from(JSON.stringify({ method: 'getAttestation' })));
    expect(res).toEqual({ ok: false, error: 'response too large' });
  });

  it('round-trips a normal small response', async () => {
    const dispatcher: EnclaveDispatcher = {
      isPlaintextAllowed: () => true,
      handle: () => Promise.resolve({ hello: 'world' }),
      openEncryptedPayload: () => Promise.reject(new Error('unused')),
    };
    const port = await listen(dispatcher);
    const res = await roundTrip(port, Buffer.from(JSON.stringify({ method: 'getAttestation' })));
    expect(res).toEqual({ ok: true, result: { hello: 'world' } });
  });
});

describe('EnclaveSession portal context handling', () => {
  const STUB_ATTESTATION_PROVIDER = {
    attest: (userData: Buffer) => Promise.resolve(Buffer.concat([Buffer.from('stub-attestation:'), userData])),
  };

  const CONTEXT = PortalAddresses.from({
    l1Portal: EthAddress.fromString('0x1111111111111111111111111111111111111111'),
    l2Portal: AztecAddress.fromStringUnsafe('0x0000000000000000000000000000000000000000000000000000000000001234'),
  });
  const OTHER_CONTEXT = PortalAddresses.from({
    l1Portal: EthAddress.fromString('0x2222222222222222222222222222222222222222'),
    l2Portal: CONTEXT.l2Portal,
  });

  const STUB_INPUT = {} as WithdrawalFinalizationInput;

  it('refuses to sign without a portal context in the sealed request', async () => {
    const { session, material } = await newSession();
    const { inner } = await dispatch(session, material, {}, {});
    expect(inner).toEqual({ ok: false, error: expect.stringContaining('requires a portal context') });
  });

  it('rejects a label that does not name the sealed context', async () => {
    const { session, material } = await newSession();
    const { inner } = await dispatch(session, material, { context: OTHER_CONTEXT }, { context: CONTEXT }, CONTEXT);
    expect(inner).toEqual({ ok: false, error: expect.stringContaining('label does not match') });
  });

  it('fails to open a payload whose label was swapped in transit', async () => {
    const { session, material } = await newSession();
    const { outer, inner } = await dispatch(
      session,
      material,
      { context: CONTEXT },
      { context: CONTEXT },
      OTHER_CONTEXT,
    );
    expect(inner).toBeUndefined();
    expect(outer.ok).toBe(false);
  });

  it('dispatches to the method handler when label, AAD, and sealed context agree', async () => {
    const { session, material } = await newSession();
    const { inner } = await dispatch(session, material, { context: CONTEXT }, { context: CONTEXT }, CONTEXT);
    // The schema error on the stub params proves dispatch got past the label checks.
    expect(inner).toEqual({ ok: false, error: expect.stringContaining('archiveRoot') });
  });

  async function newSession() {
    const material = await createEnclaveKeyMaterial(STUB_ATTESTATION_PROVIDER);
    return { session: new EnclaveSession(material, new SignatureBudget(10)), material };
  }

  // Run one sealed request through the full dispatch path, returning the outer envelope and the decrypted inner one.
  async function dispatch(
    session: EnclaveSession,
    material: Awaited<ReturnType<typeof createEnclaveKeyMaterial>>,
    inner: { context?: PortalAddresses },
    seal: { context?: PortalAddresses },
    label?: PortalAddresses,
  ) {
    const innerJson = encodeRequest('signWithdrawalFinalization', STUB_INPUT, inner.context);
    const sealed = await sealRequest(
      material.encryptionKeypair.publicKey,
      Buffer.from(innerJson, 'utf8'),
      seal.context,
    );
    const body = encodeEncryptedRequest(sealed.wirePayload, label);
    const outer = JSON.parse(await processFrame(session, Buffer.from(body, 'utf8')));
    if (!outer.ok || !('ciphertext' in outer)) {
      return { outer, inner: undefined };
    }
    const innerResponse = await sealed.openResponse(Buffer.from(outer.ciphertext, 'base64'));
    return { outer, inner: JSON.parse(innerResponse.toString('utf8')) };
  }
});
