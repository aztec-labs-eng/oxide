import { fetchBootAttestation, probeSealedAttestation } from './rpc.js';

const url = process.argv[2];
if (!url || process.argv.length !== 3 || new URL(url).pathname !== '/rpc') {
  throw new Error('usage: node probe_public.js https://FLEET_DOMAIN/rpc');
}

const attestation = await fetchBootAttestation(url);
const teeId = attestation.userData.publicKey.teeId().toString();
await probeSealedAttestation(url, attestation, teeId);
console.log(JSON.stringify({ teeId, sealedResponse: true }));
