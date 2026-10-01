import { Fr } from '@aztec-labs/aztec.js/fields';
import { BLOBS_PER_CHECKPOINT, FIELDS_PER_BLOB } from '@aztec-labs/constants';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { EthAddress } from '@aztec-labs/stdlib/block';

import { TEE_ID_HEADER, fetchUnverifiedAttestation } from '@oxide/oxide-client/enclave_transport.js';
import { ethAddressFromSecpPublicKey } from '@oxide/oxide-lib/attestation/user_data.js';
import { encodeRequest, sealEncryptedRequest } from '@oxide/oxide-lib/codec.js';
import { P256PublicKey } from '@oxide/oxide-lib/encryption.js';
import { frame } from '@oxide/oxide-lib/framing.js';

import { performance } from 'node:perf_hooks';

import type { Variant } from './corpus.js';
import { classify } from './driver.js';
import { buildSpendHistory } from './history.js';
import { assembleRequest } from './operation.js';
import { portalDomainFromEnv } from './portal_domain.js';

/**
 * Sends the largest legal `signTokenOperation` to one enclave and prints the request size and the round-trip time:
 * 64 spent notes, each created by a tx padded to the protocol maxima, in a block that fills a whole checkpoint.
 *
 * Usage: tee-loadtest:worst-case http://host:8080/rpc
 *
 * The portal domain comes from PORTAL_ADDRESS, L1_CHAIN_ID, L2_TOKEN_ADDRESS and ROLLUP_VERSION, with local-dev
 * defaults. This enclave signs for whatever portal link the request names, so the defaults work against any fleet.
 */
const SPENDS = 64;
const REQUESTS = 3;

async function main(): Promise<void> {
  const url = process.argv[2];
  if (!url || process.argv.length > 3) {
    throw new Error('Usage: tee-loadtest:worst-case http://host:8080/rpc');
  }
  const { portalDomain, usedDefaults } = portalDomainFromEnv();
  if (usedDefaults) {
    console.log('portal domain: local-dev defaults');
  }

  const history = await buildSpendHistory({
    portalDomain,
    creationTxs: 1,
    notesPerTx: SPENDS,
    targetBlobFields: BLOBS_PER_CHECKPOINT * FIELDS_PER_BLOB,
    worstCaseCreationTx: true,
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
  const innerBytes = Buffer.byteLength(encodeRequest(request.method, request.params as never));
  const hint = history.hintsByTx[0].txEffect;
  const fieldsPerSpend =
    6 +
    hint.noteHashes.length +
    hint.nullifiers.length +
    hint.l2ToL1Msgs.length +
    hint.privateLogs.reduce((acc, log) => acc + log.length, 0) +
    history.hintsByTx[0].siblingPath.length;
  console.log(
    `request: ${SPENDS} spends, ${fieldsPerSpend} hint fields per spend, ${(innerBytes / 1e6).toFixed(1)} MB of JSON`,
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
    const { body, openResponse } = await sealEncryptedRequest(
      encryptionKey,
      request.method,
      request.params as never,
      history.portalDomain,
    );
    const framed = frame(body);
    const start = performance.now();
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', [TEE_ID_HEADER]: teeAddress },
      body: new Uint8Array(framed),
      signal: AbortSignal.timeout(600_000),
    });
    const respBody = Buffer.from(await resp.arrayBuffer());
    const latencyMs = performance.now() - start;
    const { verdict, error } = await classify(resp.status, respBody, openResponse);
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
