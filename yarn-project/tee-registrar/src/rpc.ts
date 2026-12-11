import type { AttestationData } from '@oxide/oxide-lib/attestation/attestation_data.js';
import {
  decodeResponse,
  decodeResponseEnvelope,
  encodeEncryptedRequest,
  encodeRequest,
} from '@oxide/oxide-lib/codec.js';
import { P256PublicKey, sealRequest } from '@oxide/oxide-lib/encryption.js';
import { FrameReader, frame } from '@oxide/oxide-lib/framing.js';

const MAX_PROBE_BYTES = 1024 * 1024;
const PROBE_TIMEOUT_MS = 30_000;

async function postFrame(url: string, request: string, teeAddress?: string): Promise<string> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', ...(teeAddress ? { 'x-oxide-tee': teeAddress } : {}) },
    body: new Uint8Array(frame(request)),
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`host RPC returned HTTP ${response.status}`);
  if (!response.body) throw new Error('host RPC returned no body');
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const bytes = Buffer.from(value);
    size += bytes.length;
    if (size > MAX_PROBE_BYTES) throw new Error('host RPC response exceeds probe limit');
    chunks.push(bytes);
  }
  const body = Buffer.concat(chunks);
  const frames = new FrameReader().push(body);
  if (frames.length !== 1 || frames[0].length + 4 !== body.length) {
    throw new Error('host RPC returned an incomplete or extra frame');
  }
  return frames[0].toString('utf8');
}

export async function fetchBootAttestation(url: string): Promise<AttestationData> {
  return decodeResponse('getAttestation', await postFrame(url, encodeRequest('getAttestation', undefined)));
}

/** A fresh HPKE context and authenticated response prove possession of the attested P-256 key. */
export async function probeSealedAttestation(
  url: string,
  expected: AttestationData,
  teeAddress?: string,
): Promise<void> {
  const key = P256PublicKey.fromCoordinates({
    x: expected.userData.encPubKeyX,
    y: expected.userData.encPubKeyY,
  });
  const sealed = await sealRequest(key, Buffer.from(encodeRequest('getAttestation', undefined)));
  const outer = await decodeResponseEnvelope(
    await postFrame(url, encodeEncryptedRequest(sealed.wirePayload), teeAddress),
  );
  if (outer.kind !== 'encrypted') throw new Error('host did not return an HPKE-sealed response');
  const inner = (await sealed.openResponse(outer.ciphertext)).toString('utf8');
  const current = await decodeResponse('getAttestation', inner);
  const a = current.userData;
  const b = expected.userData;
  if (!a.publicKey.equals(b.publicKey)) throw new Error('sealed probe returned a different publicKey');
  if (!a.encPubKeyX.equals(b.encPubKeyX)) throw new Error('sealed probe returned a different encPubKeyX');
  if (!a.encPubKeyY.equals(b.encPubKeyY)) throw new Error('sealed probe returned a different encPubKeyY');
}
