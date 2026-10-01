import { Fr } from '@aztec/aztec.js/fields';
import { SpongeBlob } from '@aztec/blob-lib';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { EthAddress } from '@aztec/stdlib/block';

import { TEE_ID_HEADER, fetchUnverifiedAttestation } from '@oxide/oxide-client/enclave_transport.js';
import { ethAddressFromSecpPublicKey } from '@oxide/oxide-lib/attestation/user_data.js';
import { encodeEncryptedRequest, encodeRequest } from '@oxide/oxide-lib/codec.js';
import { P256PublicKey, sealRequest } from '@oxide/oxide-lib/encryption.js';
import { frame } from '@oxide/oxide-lib/framing.js';

import { performance } from 'node:perf_hooks';

import type { Variant } from './corpus.js';
import { classify } from './driver.js';
import { buildSpendHistory } from './history.js';
import { assembleRequest } from './operation.js';
import { portalContextFromEnv } from './portal_context.js';

/**
 * Sends the largest legal `signTokenOperation` to one enclave and prints the request size and the round-trip time:
 * 64 spent notes whose creation block fills a whole checkpoint, so every spend carries all 24576 blob fields.
 *
 * Usage: tee-loadtest:worst-case http://host:8080/rpc
 *
 * The portal context comes from PORTAL_ADDRESS, L1_CHAIN_ID, L2_TOKEN_ADDRESS and ROLLUP_VERSION, with local-dev
 * defaults. This enclave is bound to one portal context at boot, so the variables must name the deployment's.
 */
const SPENDS = 64;
const REQUESTS = 3;

async function main(): Promise<void> {
  const url = process.argv[2];
  if (!url || process.argv.length > 3) {
    throw new Error('Usage: tee-loadtest:worst-case http://host:8080/rpc');
  }
  const { portalContext, usedDefaults } = portalContextFromEnv();
  if (usedDefaults) {
    console.log(
      'portal context: local-dev defaults (set PORTAL_ADDRESS, L1_CHAIN_ID, L2_TOKEN_ADDRESS, ROLLUP_VERSION for a fleet)',
    );
  }

  const history = await buildSpendHistory({
    portalContext,
    creationTxs: 1,
    notesPerTx: SPENDS,
    targetBlobFields: SpongeBlob.MAX_FIELDS,
  });
  const variant: Variant = {
    indexes: Array.from({ length: SPENDS }, (_, i) => i),
    noteRandomness: Array.from({ length: SPENDS }, () => Fr.random()),
    withdrawalRandomness: [],
    l2Owner: await AztecAddress.random(),
    l1Recipient: EthAddress.random(),
    refundExecutor: EthAddress.random(),
  };
  const request = await assembleRequest({ kind: 'spend', ...history }, variant);
  const inner = encodeRequest(request.method, request.params as never);
  const fieldsPerSpend = history.sharedHints.checkpointBlobFields.length;
  console.log(
    `request: ${SPENDS} spends, ${fieldsPerSpend} blob fields per spend, ${(Buffer.byteLength(inner) / 1e6).toFixed(1)} MB of JSON`,
  );

  const attestation = await fetchUnverifiedAttestation(url);
  const teeAddress = ethAddressFromSecpPublicKey({
    x: attestation.userData.publicKeyX,
    y: attestation.userData.publicKeyY,
  }).toString();
  const encryptionKey = P256PublicKey.fromCoordinates({
    x: attestation.userData.encPubKeyX,
    y: attestation.userData.encPubKeyY,
  });
  console.log(`enclave: ${teeAddress} at ${url}`);

  for (let i = 0; i <= REQUESTS; i++) {
    const sealed = await sealRequest(encryptionKey, Buffer.from(inner, 'utf8'));
    const framed = frame(encodeEncryptedRequest(sealed.wirePayload));
    const start = performance.now();
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', [TEE_ID_HEADER]: teeAddress },
      body: new Uint8Array(framed),
      signal: AbortSignal.timeout(600_000),
    });
    const respBody = Buffer.from(await resp.arrayBuffer());
    const latencyMs = performance.now() - start;
    const { verdict, error } = await classify(resp.status, respBody, sealed.openResponse);
    const label = i === 0 ? 'warmup' : `request ${i}`;
    console.log(
      `${label}: ${(framed.byteLength / 1e6).toFixed(1)} MB sealed, ${latencyMs.toFixed(0)} ms, ${verdict}` +
        (error ? ` (${error.slice(0, 200)})` : ''),
    );
  }
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
