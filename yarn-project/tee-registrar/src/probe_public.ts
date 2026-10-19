import { ethAddressFromSecpPublicKey } from '@oxide/oxide-lib/attestation/enclave_eth_address.js';

import { fetchBootAttestation, probeSealedAttestation } from './rpc.js';

const url = process.argv[2];
if (!url || process.argv.length !== 3 || new URL(url).pathname !== '/rpc') {
  throw new Error('usage: node probe_public.js https://FLEET_DOMAIN/rpc');
}

const attestation = await fetchBootAttestation(url);
const teeAddress = ethAddressFromSecpPublicKey({
  x: attestation.userData.publicKeyX,
  y: attestation.userData.publicKeyY,
}).toString();
await probeSealedAttestation(url, attestation, teeAddress);
console.log(JSON.stringify({ teeAddress, sealedResponse: true }));
