// Enclave liveness + identity probe for the host agents. Sends `getAttestation` — the one RPC the
// enclave answers in plaintext — to the local proxy and prints the attested secp256k1 pubkey X.
// Exits non-zero if the enclave does not answer, so callers can treat it as a liveness check.
//
// This lives in Node rather than the shell scripts because the wire format is length-prefixed frames:
// the 4-byte header contains NUL bytes, which bash command substitution silently drops.
const port = process.env.PROXY_HTTP_PORT ?? '8080';
const timeoutMs = Number(process.env.PROBE_TIMEOUT_MS ?? 30_000);

const body = Buffer.from(JSON.stringify({ method: 'getAttestation' }), 'utf8');
const framed = Buffer.alloc(4 + body.length);
framed.writeUInt32BE(body.length, 0);
body.copy(framed, 4);

try {
  const resp = await fetch(`http://127.0.0.1:${port}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: framed,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) {
    console.error(`proxy returned HTTP ${resp.status}`);
    process.exit(1);
  }
  const reply = Buffer.from(await resp.arrayBuffer());
  const envelope = JSON.parse(reply.subarray(4).toString('utf8'));
  if (!envelope.ok) {
    console.error(`enclave error: ${envelope.error}`);
    process.exit(1);
  }
  console.log(envelope.result.userData.publicKeyX);
} catch (err) {
  console.error(`enclave unreachable: ${err.message}`);
  process.exit(1);
}
