import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';

import type { Hex } from 'viem';

import { address, hex40, hex64, parseJson, record, requireValue, stringField } from '../lib/commands.js';
import { type DeployEnvironment, deployEnvironment } from '../lib/environment.js';
import { bucketPattern } from '../lib/release_schema.js';
import {
  catalogPath,
  parseCatalogRef,
  publishCatalogFile,
  publishCatalogJson,
  readCatalogPointer,
  sha256,
  writeCatalogPointer,
} from '../lib/s3_catalog_store.js';
import { sameRef } from '../lib/unit_record.js';
import { type HostRelease, parseHostRelease, releasePointer } from './host_release.js';
import {
  type PortalFacts,
  type PublicTeeDiscovery,
  type PublicTeeManifest,
  checkPublicTeeStage,
  discoveryPath,
  requireEifMeasurements,
  requireTokenArtifact,
  verifyPublicTeePortal,
} from './public_artifacts.js';

// A fleet here for a Portal deployed elsewhere runs that Portal's approved enclave from the public TEE registry. Hosts
// reach only S3, so the import copies the enclave and token artifact into this environment's catalog and writes a
// host release for them with host bundles built here. Nothing in it stands for a bridge.

async function download(url: string, file: string): Promise<void> {
  // A rerun into a populated stage directory reuses what is already there; checkPublicTeeStage re-checks every digest.
  if (existsSync(file)) return;
  const response = await fetch(url);
  requireValue(response.ok && response.body, `cannot download ${url}: HTTP ${response.status}`);
  // An EIF is hundreds of MiB, so blobs stream to disk. Renaming keeps an interrupted download from looking complete.
  const partial = `${file}.part`;
  rmSync(partial, { force: true });
  await pipeline(
    Readable.fromWeb(response.body as ReadableStream),
    createWriteStream(partial, { flags: 'wx', mode: 0o600 }),
  );
  renameSync(partial, file);
}

// Stages the release a Portal's discovery document names as publish_public_tee_artifacts staged it: release.json,
// manifest.json and blobs/<sha256>. checkPublicTeeStage checks every digest, so the transport needs no trust.
export async function stagePublicRelease(
  registry: string,
  chainId: number,
  portal: string,
  directory: string,
): Promise<ReturnType<typeof checkPublicTeeStage>> {
  const base = registry.replace(/\/+$/, '');
  requireValue(/^https?:\/\/[A-Za-z0-9.-]+(:[0-9]+)?$/.test(base), 'invalid public registry URL');
  const stage = path.resolve(directory);
  mkdirSync(path.join(stage, 'blobs'), { recursive: true });
  await download(`${base}/${discoveryPath({ bridge: { l1ChainId: chainId, portal } } as PublicTeeDiscovery)}`,
    path.join(stage, 'release.json'));
  const discovery = record(parseJson(readFileSync(path.join(stage, 'release.json')), 'release.json'), 'discovery');
  const manifestPath = stringField(record(discovery.manifest, 'discovery manifest').path, 'manifest path',
    /^tee\/v1\/releases\/[a-f0-9]{64}\.json$/);
  await download(`${base}/${manifestPath}`, path.join(stage, 'manifest.json'));
  const manifest = record(parseJson(readFileSync(path.join(stage, 'manifest.json')), 'manifest.json'), 'manifest');
  for (const item of Object.values(record(manifest.artifacts, 'manifest artifacts'))) {
    const digest = stringField(record(item, 'manifest artifact').sha256, 'artifact SHA256', hex64);
    await download(`${base}/tee/v1/blobs/${digest}`, path.join(stage, 'blobs', digest));
  }
  return checkPublicTeeStage(stage);
}

// The manifest's Portal, which must be on this environment's chain.
function manifestPortal(manifest: PublicTeeManifest, environment: DeployEnvironment): PortalFacts {
  const { bridge } = manifest;
  requireValue(
    bridge.l1ChainId === environment.chain.chainId &&
      bridge.l1GenesisHash.toLowerCase() === environment.chain.genesisHash.toLowerCase(),
    `public release is on another chain than ${environment.name}`,
  );
  return {
    l1ChainId: bridge.l1ChainId,
    l1GenesisHash: bridge.l1GenesisHash,
    portal: bridge.portal,
    rollup: bridge.rollup,
    rollupVersion: bridge.rollupVersion,
    token: bridge.l2Token.address,
    portalDeployment: { blockNumber: bridge.portalDeploymentBlock, codeHash: bridge.portalCodeHash },
  };
}

// A release ID names what the hosts run, as tee_release_build.sh's does: here the Portal and public release in place
// of the bridge revision.
export function importedReleaseId(manifest: PublicTeeManifest, manifestSha256: string, runtime: string, proxy: string) {
  const inputs = [`${manifest.bridge.l1ChainId}:${manifest.bridge.portal}`, manifestSha256,
    manifest.measurements.PCR0.toLowerCase(), runtime, proxy];
  return `enc-${sha256(Buffer.from(inputs.map(value => `${value}\0`).join(''))).slice(0, 12)}`;
}

// import_tee_release PORTAL REGISTRY_URL L1_RPC_URL STAGE_DIR: stages the public release of a Portal on this
// environment's chain. The EIF must measure as published, the token artifact must be the Portal's token class, and the
// renounced Portal must approve this PCR0 and no other.
export async function importTeeRelease(args: string[]): Promise<void> {
  const [portalArg, registry, rpcUrl, directory, ...extra] = args;
  requireValue(portalArg && registry && rpcUrl && directory && extra.length === 0,
    'usage: import_tee_release PORTAL REGISTRY_URL L1_RPC_URL STAGE_DIR');
  const portal = stringField(portalArg, 'Portal address', address).toLowerCase();
  const environment = deployEnvironment();
  const { manifest, discovery } = await stagePublicRelease(registry, environment.chain.chainId, portal, directory);
  const facts = manifestPortal(manifest, environment);
  requireValue(facts.portal === portal, 'public release names another Portal');
  const blob = (name: keyof PublicTeeManifest['artifacts']) =>
    path.join(directory, 'blobs', manifest.artifacts[name].sha256);
  requireEifMeasurements(blob('eif'), manifest.measurements);
  await requireTokenArtifact(readFileSync(blob('l2TokenContract')), manifest.bridge.l2Token.classId);
  await verifyPublicTeePortal(facts, discovery.approvedPcr0Hash as Hex, rpcUrl);
  console.log(JSON.stringify({ portal, manifest: discovery.manifest, measurements: manifest.measurements }, null, 2));
}

// publish_imported_tee_release STAGE_DIR CHECK_FILE BUNDLE_RECEIPT RELEASES_BUCKET: publishes a prepared public release
// into this environment's catalog with the host bundles publish_tee_host_bundles published from the deploy commit, then
// a host release for them. A rerun publishes nothing new. Prints the host release reference.
export function publishImportedTeeRelease(args: string[]): void {
  const [directory, checkFile, receiptFile, bucket, ...extra] = args;
  requireValue(directory && checkFile && receiptFile && bucket && extra.length === 0,
    'usage: publish_imported_tee_release STAGE_DIR CHECK_FILE BUNDLE_RECEIPT RELEASES_BUCKET');
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  const environment = deployEnvironment();
  const env = environment.name;
  const { manifest, discovery } = checkPublicTeeStage(directory);
  const facts = manifestPortal(manifest, environment);
  // Measuring the EIF and reading the Portal need nitro-cli and an L1, so import_tee_release ran both and recorded what
  // it verified. Binding this publish to that record keeps the step that writes from running on an unverified stage.
  const checked = record(parseJson(readFileSync(checkFile), checkFile), 'import_tee_release record');
  const checkedManifest = record(checked.manifest, 'import_tee_release record manifest');
  requireValue(
    checkedManifest.path === discovery.manifest.path &&
      checkedManifest.sha256 === discovery.manifest.sha256 &&
      stringField(checked.portal, 'import_tee_release record Portal', address).toLowerCase() === facts.portal,
    'stage was not verified by import_tee_release, or that verification named another release',
  );
  const bundles = record(parseJson(readFileSync(receiptFile), receiptFile), 'host bundle receipt');
  const hostRuntimeBundle = parseCatalogRef(bundles.hostRuntimeBundle, env, 'artifacts/host/runtime/');
  const proxyBundle = parseCatalogRef(bundles.proxyBundle, env, 'artifacts/host/proxy/');
  const blob = (name: keyof PublicTeeManifest['artifacts'], directoryName: string) =>
    publishCatalogFile(
      bucket,
      catalogPath(env, directoryName),
      path.join(directory, 'blobs', manifest.artifacts[name].sha256),
      digest => `${digest}/${manifest.artifacts[name].filename}`,
    );
  const eif = blob('eif', 'artifacts/host/eif');
  const token = blob('l2TokenContract', 'artifacts/contracts/l2-token');
  const id = importedReleaseId(manifest, discovery.manifest.sha256, hostRuntimeBundle.sha256, proxyBundle.sha256);
  const host: HostRelease = {
    environment: env,
    hostReleaseId: id,
    requires: {},
    publicRelease: {
      manifest: discovery.manifest,
      portalDeployment: facts.portalDeployment,
      l2Artifact: { ...token, classId: manifest.bridge.l2Token.classId },
      hostSourceCommit: stringField(bundles.sourceCommit, 'host bundle commit', hex40),
    },
    sourceCommit: manifest.build.sourceCommit,
    builder: manifest.build.builder,
    dockerImageId: manifest.build.dockerImageId,
    eif,
    measurements: manifest.measurements,
    bridgeContext: {
      PORTAL_ADDRESS: facts.portal,
      L1_CHAIN_ID: String(facts.l1ChainId),
      L2_TOKEN_ADDRESS: facts.token,
      ROLLUP_VERSION: facts.rollupVersion,
    },
    hostRuntimeBundle,
    proxyBundle,
  };
  parseHostRelease(host, env);
  const ref = publishCatalogJson(bucket, env, `deployments/host/${id}`, host);
  const pointer = readCatalogPointer(bucket, env, releasePointer(id), `deployments/host/${id}/`);
  if (pointer) requireValue(sameRef(pointer.ref, ref), `host release ${id} already names another record`);
  else writeCatalogPointer(bucket, env, releasePointer(id), ref, undefined);
  console.log(JSON.stringify(ref, null, 2));
}
