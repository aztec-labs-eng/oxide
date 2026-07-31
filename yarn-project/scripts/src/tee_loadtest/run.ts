import { requireDeployEnv } from '@oxide/deploy-lib/aws_env.js';
import { fetchUnverifiedAttestation } from '@oxide/oxide-client/enclave_transport.js';
import { ethAddressFromSecpPublicKey } from '@oxide/oxide-lib/attestation/user_data.js';
import { encodeEncryptedRequest, encodeRequest } from '@oxide/oxide-lib/codec.js';
import { P256PublicKey, sealRequest } from '@oxide/oxide-lib/encryption.js';
import { frame } from '@oxide/oxide-lib/framing.js';

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';

import { loadCorpus } from './corpus.js';
import { type PreparedRequest, type StepSpec, runLoadSteps } from './driver.js';
import { assembleRequest } from './operation.js';
import { hydratePortalEnvFromAws, portalContextFromEnv } from './portal_context.js';

function parseSteps(spec: string): StepSpec[] {
  return spec.split(',').map(part => {
    const m = part.trim().match(/^(\d+(?:\.\d+)?)x(\d+)$/);
    if (!m) {
      throw new Error(`bad step '${part}': expected <rate>x<seconds>, e.g. 10x60`);
    }
    return { rate: parseFloat(m[1]), durationSec: parseInt(m[2], 10) };
  });
}

/**
 * Replays a fabricated corpus against a TEE at fixed arrival rates and reports latency + verdict breakdown per
 * step. Rotates through histories and variants, sealing each request fresh (unique wire bytes per request).
 */
async function main() {
  const { values } = parseArgs({
    options: {
      corpus: { type: 'string' },
      url: { type: 'string' },
      steps: { type: 'string', default: '1x30' },
      warmup: { type: 'string', default: '10' },
      timeout: { type: 'string', default: '240000' },
      'max-in-flight': { type: 'string', default: '256' },
      'prepare-depth': { type: 'string', default: '16' },
      out: { type: 'string' },
      env: { type: 'string' },
      version: { type: 'string' },
    },
  });
  if ((values.env !== undefined) !== (values.version !== undefined)) {
    throw new Error('--env and --version must be passed together');
  }
  if (values.env) {
    await hydratePortalEnvFromAws(requireDeployEnv(values.env), values.version!);
  }
  const url = values.url ?? process.env.TEE_ENCLAVE_HTTP_URL;
  if (!values.corpus || !url) {
    throw new Error(
      'Usage: tee-loadtest:run --corpus <dir> [--url http://host:8080/rpc] [--steps 5x60,10x60] [--warmup s] ' +
        '[--timeout ms] [--max-in-flight n] [--prepare-depth n] [--out report.json] [--env dev --version vN] ' +
        '(url falls back to TEE_ENCLAVE_HTTP_URL, which --env resolves from SSM)',
    );
  }

  const corpus = await loadCorpus(values.corpus);
  // A corpus fabricated for a different portal context would only produce sealed inner-errors; fail fast instead.
  if (values.env) {
    const { portalContext } = portalContextFromEnv();
    const m = corpus.manifest.portalContext;
    const mismatches = [
      ['l1Portal', m.l1Portal?.toLowerCase(), portalContext.l1Portal.toString().toLowerCase()],
      ['l1ChainId', m.l1ChainId, portalContext.l1ChainId.toString()],
      ['l2Portal', m.l2Portal?.toLowerCase(), portalContext.l2Portal.toString().toLowerCase()],
      ['rollupVersion', m.rollupVersion, portalContext.rollupVersion.toString()],
    ].filter(([, a, b]) => a !== b);
    if (mismatches.length > 0) {
      throw new Error(
        `corpus portal context does not match ${values.env}/${values.version}: ` +
          mismatches.map(([k, a, b]) => `${k} corpus=${a} env=${b}`).join(', '),
      );
    }
  }
  console.log(
    `corpus: ${corpus.manifest.opClass}, ${corpus.histories.length} histories x ${corpus.manifest.variantsPerHistory} variants, ` +
      `~${(corpus.manifest.approxRequestBytes / 1024).toFixed(0)}KB/request, portal ${JSON.stringify(corpus.manifest.portalContext)}`,
  );

  const attestation = await fetchUnverifiedAttestation(url);
  const encryptionKey = P256PublicKey.fromCoordinates({
    x: attestation.userData.encPubKeyX,
    y: attestation.userData.encPubKeyY,
  });
  console.log(
    `target ${url}: enclave key fetched (pubkey x=${attestation.userData.publicKeyX.toString().slice(0, 18)}…)`,
  );

  let cursor = 0;
  const prepare = async (): Promise<PreparedRequest> => {
    const historyIdx = cursor % corpus.histories.length;
    const variants = corpus.variants[historyIdx];
    const variant = variants[Math.floor(cursor / corpus.histories.length) % variants.length];
    cursor++;
    const request = await assembleRequest(corpus.histories[historyIdx], variant);
    const inner = encodeRequest(request.method, request.params as never);
    const sealed = await sealRequest(encryptionKey, Buffer.from(inner, 'utf8'));
    return { body: frame(encodeEncryptedRequest(sealed.wirePayload)), open: sealed.openResponse };
  };

  const steps = parseSteps(values.steps);
  const results = await runLoadSteps({
    url,
    steps,
    warmupSec: parseInt(values.warmup, 10),
    timeoutMs: parseInt(values.timeout, 10),
    maxInFlight: parseInt(values['max-in-flight'], 10),
    prepareDepth: parseInt(values['prepare-depth'], 10),
    prepare,
    log: msg => console.log(msg),
    teeAddress: ethAddressFromSecpPublicKey({
      x: attestation.userData.publicKeyX,
      y: attestation.userData.publicKeyY,
    }).toString(),
  });

  console.table(
    results.map(r => ({
      'rate (rps)': r.rate,
      'duration (s)': r.durationSec,
      completed: r.completed,
      ok: r.verdicts.ok ?? 0,
      'inner-err': r.verdicts['inner-error'] ?? 0,
      'other-err': r.completed - (r.verdicts.ok ?? 0) - (r.verdicts['inner-error'] ?? 0),
      shed: r.shed,
      'p50 (ms)': Math.round(r.latencyMs.p50),
      'p90 (ms)': Math.round(r.latencyMs.p90),
      'p99 (ms)': Math.round(r.latencyMs.p99),
      'max (ms)': Math.round(r.latencyMs.max),
      'lateness p99 (ms)': Math.round(r.latenessMs.p99),
    })),
  );
  for (const r of results) {
    for (const sample of r.errorSamples) {
      console.log(`  [${r.rate}rps] ${sample}`);
    }
  }

  if (values.out) {
    mkdirSync(dirname(values.out), { recursive: true });
    writeFileSync(values.out, JSON.stringify({ config: { url, steps, manifest: corpus.manifest }, results }, null, 2));
    console.log(`report written to ${values.out}`);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
