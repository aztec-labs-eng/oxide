import { routableTeeAddresses } from '@oxide/deploy-lib/cloudmap.js';
import { type DeploymentEnv, requireDeploymentEnv } from '@oxide/deploy-lib/deployment_env.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { fetchUnverifiedAttestation } from '@oxide/oxide-client/enclave_transport.js';
import { ethAddressFromSecpPublicKey } from '@oxide/oxide-lib/attestation/user_data.js';
import { sealEncryptedRequest } from '@oxide/oxide-lib/codec.js';
import { P256PublicKey } from '@oxide/oxide-lib/encryption.js';
import { frame } from '@oxide/oxide-lib/framing.js';

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';

import { fleetClients, fleetNames } from '../fleet/fleet_infra.js';
import { loadCorpus } from './corpus.js';
import { type PreparedRequest, type StepSpec, runLoadSteps } from './driver.js';
import { assembleRequest } from './operation.js';
import { hydratePortalEnvFromAws, portalDomainFromEnv } from './portal_domain.js';

function parseSteps(spec: string): StepSpec[] {
  return spec.split(',').map(part => {
    const m = part.trim().match(/^(\d+(?:\.\d+)?)x(\d+)$/);
    if (!m) {
      throw new Error(`bad step '${part}': expected <rate>x<seconds>, e.g. 10x60`);
    }
    return { rate: parseFloat(m[1]), durationSec: parseInt(m[2], 10) };
  });
}

interface SealTarget {
  teeAddress: string;
  encryptionKey: P256PublicKey;
}

/** Fetch an attestation (pinned to `teeAddress` when given) and derive the identity + key to seal against. */
async function fetchSealTarget(url: string, teeAddress?: string): Promise<SealTarget> {
  const attestation = await fetchUnverifiedAttestation(url, undefined, teeAddress);
  const derived = ethAddressFromSecpPublicKey({
    x: attestation.userData.publicKeyX,
    y: attestation.userData.publicKeyY,
  })
    .toString()
    .toLowerCase();
  if (teeAddress && derived !== teeAddress) {
    throw new Error(`asked ${url} for enclave ${teeAddress} but ${derived} answered`);
  }
  return {
    teeAddress: derived,
    encryptionKey: P256PublicKey.fromCoordinates({
      x: attestation.userData.encPubKeyX,
      y: attestation.userData.encPubKeyY,
    }),
  };
}

/** Enumerate the version's routable enclaves from Cloud Map and fetch each one's keys through the router. */
async function fleetSealTargets(url: string, deploymentEnv: DeploymentEnv, version: string): Promise<SealTarget[]> {
  const namespaceName = await VersionState.forDeploymentEnv(deploymentEnv, version).fleetCloudMapNamespaceName();
  const addresses = await routableTeeAddresses(
    fleetClients().cloudMap,
    namespaceName,
    fleetNames(deploymentEnv, version).cloudMapService,
  );
  if (addresses.length === 0) {
    throw new Error(`no routable enclave in the ${deploymentEnv}/${version} fleet`);
  }
  return await Promise.all(addresses.map(address => fetchSealTarget(url, address)));
}

/**
 * Replays a fabricated corpus against a TEE fleet at fixed arrival rates and reports latency + verdict breakdown
 * per step. Rotates through histories, variants and enclaves (the fleet from Cloud Map with
 * --deployment-env, else whichever enclave answered the attestation fetch), sealing each request fresh for
 * the enclave it is pinned to.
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
      'deployment-env': { type: 'string' },
      version: { type: 'string' },
    },
  });
  if ((values['deployment-env'] !== undefined) !== (values.version !== undefined)) {
    throw new Error('--deployment-env and --version must be passed together');
  }
  const deploymentEnv = values['deployment-env'] ? requireDeploymentEnv(values['deployment-env']) : undefined;
  if (deploymentEnv) {
    await hydratePortalEnvFromAws(deploymentEnv, values.version!);
  }
  const url = values.url ?? process.env.TEE_ENCLAVE_HTTP_URL;
  if (!values.corpus || !url) {
    throw new Error(
      'Usage: tee-loadtest:run --corpus <dir> [--url http://host:8080/rpc] [--steps 5x60,10x60] [--warmup s] ' +
        '[--timeout ms] [--max-in-flight n] [--prepare-depth n] [--out report.json] [--deployment-env dev --version vN] ' +
        '(url falls back to TEE_ENCLAVE_HTTP_URL, which --deployment-env resolves from SSM)',
    );
  }

  const corpus = await loadCorpus(values.corpus);
  // The enclave signs whatever portal link the request names, so fail fast on a corpus fabricated for another portal.
  if (values['deployment-env']) {
    const { portalDomain } = portalDomainFromEnv();
    const m = corpus.manifest.portalDomain;
    const mismatches = [
      ['l1Portal', m.l1Portal?.toLowerCase(), portalDomain.l1Portal.toString().toLowerCase()],
      ['l1ChainId', m.l1ChainId, portalDomain.l1ChainId.toString()],
      ['l2Portal', m.l2Portal?.toLowerCase(), portalDomain.l2Token.toString().toLowerCase()],
      ['rollupVersion', m.rollupVersion, portalDomain.rollupVersion.toString()],
      ['teeRegistry', m.teeRegistry?.toLowerCase(), portalDomain.teeRegistry.toString().toLowerCase()],
    ].filter(([, a, b]) => a !== b);
    if (mismatches.length > 0) {
      throw new Error(
        `corpus portal domain does not match ${values['deployment-env']}/${values.version}: ` +
          mismatches.map(([k, a, b]) => `${k} corpus=${a} env=${b}`).join(', '),
      );
    }
  }
  console.log(
    `corpus: ${corpus.manifest.opClass}, ${corpus.histories.length} histories x ${corpus.manifest.variantsPerHistory} variants, ` +
      `~${(corpus.manifest.approxRequestBytes / 1024).toFixed(0)}KB/request, portal ${JSON.stringify(corpus.manifest.portalDomain)}`,
  );

  const targets = deploymentEnv
    ? await fleetSealTargets(url, deploymentEnv, values.version!)
    : [await fetchSealTarget(url)];
  console.log(`target ${url}: sealing for ${targets.length} enclave(s): ${targets.map(t => t.teeAddress).join(', ')}`);

  let cursor = 0;
  const prepare = async (): Promise<PreparedRequest> => {
    const historyIdx = cursor % corpus.histories.length;
    const variants = corpus.variants[historyIdx];
    const variant = variants[Math.floor(cursor / corpus.histories.length) % variants.length];
    const target = targets[cursor % targets.length];
    cursor++;
    const history = corpus.histories[historyIdx];
    const request = await assembleRequest(history, variant);
    const { body, openResponse } = await sealEncryptedRequest(
      target.encryptionKey,
      request.method,
      request.params as never,
      history.portalDomain,
    );
    return {
      body: frame(body),
      open: openResponse,
      teeAddress: target.teeAddress,
    };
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
