import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { address, bytes32, cleanCommit, hex40, hex64, parseJson, record, requireValue, stringField } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { type Measurements, bucketPattern, parseMeasurements } from '../lib/release_schema.js';
import {
  type CatalogRef,
  catalogPath,
  fetchCatalogJson,
  fileSha256,
  parseCatalogRef,
  publishCatalogJson,
  readCatalogPointer,
  writeCatalogPointer,
} from '../lib/s3_catalog_store.js';

// The TeeRegistry on this environment's chain that a public release was published for, as the import verified it.
export type PublicRegistry = {
  l1ChainId: number;
  address: string;
  rollupVersion: string;
  deployment: { blockNumber: string; codeHash: string };
};

// A release imported from the public TEE registry runs the enclave that a TeeRegistry deployed elsewhere accepts. The
// release names that public release by content and the registry it was published for. Its host bundles are built
// here, from `hostSourceCommit`.
export type PublicReleaseSource = {
  manifest: CatalogRef;
  teeRegistry: PublicRegistry;
  hostSourceCommit: string;
};

// The host release is an artifact, not a unit, and it depends on no unit. The enclave takes the bridge of each request
// from the client, so one release serves every bridge whose TeeRegistry accepts its PCR0. An imported release has
// `publicRelease`.
export type HostRelease = {
  environment: string;
  hostReleaseId: string;
  publicRelease?: PublicReleaseSource;
  sourceCommit: string;
  builder: Record<string, unknown>;
  dockerImageId: string;
  eif: CatalogRef;
  measurements: Measurements;
  hostRuntimeBundle: CatalogRef;
  proxyBundle: CatalogRef;
};

export function parseHostRelease(value: unknown, environment: string): HostRelease {
  const r = record(value, 'host release');
  requireValue(r.environment === environment, 'host release belongs to another environment');
  const hostReleaseId = stringField(r.hostReleaseId, 'hostReleaseId', /^enc-[a-z0-9-]{1,27}$/);
  // A release of an enclave built for one bridge cannot serve the client-supplied bridge of a request.
  requireValue(
    r.requires === undefined && r.bridgeContext === undefined,
    'host release was built for one bridge; build a new host release',
  );
  const eif = parseCatalogRef(r.eif, environment, 'artifacts/host/eif/');
  const hostRuntimeBundle = parseCatalogRef(r.hostRuntimeBundle, environment, 'artifacts/host/runtime/');
  const proxyBundle = parseCatalogRef(r.proxyBundle, environment, 'artifacts/host/proxy/');
  requireValue(eif.path === catalogPath(environment, `artifacts/host/eif/${eif.sha256}/oxide.eif`), 'invalid EIF path');
  requireValue(
    hostRuntimeBundle.path ===
      catalogPath(environment, `artifacts/host/runtime/${hostRuntimeBundle.sha256}/host-runtime.tar.gz`),
    'invalid runtime path',
  );
  requireValue(
    proxyBundle.path === catalogPath(environment, `artifacts/host/proxy/${proxyBundle.sha256}/proxy.bundle`),
    'invalid proxy path',
  );
  return {
    environment,
    hostReleaseId,
    ...(r.publicRelease === undefined ? {} : { publicRelease: parsePublicRelease(r.publicRelease) }),
    sourceCommit: stringField(r.sourceCommit, 'sourceCommit', hex40),
    builder: record(r.builder, 'builder'),
    dockerImageId: stringField(r.dockerImageId, 'dockerImageId', /^sha256:[a-f0-9]{64}$/),
    eif,
    measurements: parseMeasurements(r.measurements),
    hostRuntimeBundle,
    proxyBundle,
  };
}

export function parsePublicRegistry(value: unknown, what: string): PublicRegistry {
  const r = record(value, what);
  const deployment = record(r.deployment, `${what}.deployment`);
  requireValue(Number.isSafeInteger(r.l1ChainId) && (r.l1ChainId as number) > 0, `invalid ${what}.l1ChainId`);
  return {
    l1ChainId: r.l1ChainId as number,
    address: stringField(r.address, `${what}.address`, address).toLowerCase(),
    rollupVersion: stringField(r.rollupVersion, `${what}.rollupVersion`, /^(0|[1-9][0-9]*)$/),
    deployment: {
      blockNumber: stringField(deployment.blockNumber, `${what}.deployment.blockNumber`, /^[1-9][0-9]*$/),
      codeHash: stringField(deployment.codeHash, `${what}.deployment.codeHash`, bytes32).toLowerCase(),
    },
  };
}

function parsePublicRelease(value: unknown): PublicReleaseSource {
  const r = record(value, 'publicRelease');
  const manifest = record(r.manifest, 'publicRelease.manifest');
  const digest = stringField(manifest.sha256, 'publicRelease.manifest.sha256', hex64);
  // The registry's own key: content addressed and the same in every environment, not a catalog path.
  requireValue(manifest.path === `tee/v1/releases/${digest}.json`, 'invalid public release path');
  return {
    manifest: { path: manifest.path, sha256: digest },
    teeRegistry: parsePublicRegistry(r.teeRegistry, 'publicRelease.teeRegistry'),
    hostSourceCommit: stringField(r.hostSourceCommit, 'publicRelease.hostSourceCommit', hex40),
  };
}

// The release ID hashes what the hosts run, so a build with an ID that is already published reuses that release.
// `deployments/host/<id>/current.json` names it once it is published.
export function releasePointer(id: string): string {
  return `deployments/host/${id}/current.json`;
}

// The published release with this build's ID, after checking that it holds the same enclave and bundles.
function publishedRelease(directory: string, bucket: string, environment: string): CatalogRef | undefined {
  const read = (name: string): unknown => parseJson(readFileSync(path.join(directory, name)), name);
  const id = readFileSync(path.join(directory, 'enclave-id'), 'utf8').trim();
  const pointer = readCatalogPointer(bucket, environment, releasePointer(id), `deployments/host/${id}/`);
  if (!pointer) return undefined;
  const host = parseHostRelease(fetchCatalogJson(bucket, pointer.ref), environment);
  requireValue(host.hostReleaseId === id, 'published host release has another ID');
  const built = parseMeasurements(read('../enclave-release/first/measurements.json'));
  requireValue(
    (['PCR0', 'PCR1', 'PCR2'] as const).every(pcr => host.measurements[pcr] === built[pcr]),
    'published host release measures another enclave',
  );
  requireValue(
    fileSha256(path.join(directory, 'host-runtime.tar.gz')) === host.hostRuntimeBundle.sha256 &&
      fileSha256(path.join(directory, 'proxy.bundle')) === host.proxyBundle.sha256,
    'published host release holds other host bundles',
  );
  requireValue(!host.publicRelease, 'published host release was imported from the public registry');
  return pointer.ref;
}

// find_host_release RELEASE_DIR BUCKET: prints the published release with this build's ID, or nothing.
export function findHostRelease(args: string[]): void {
  const [directory, bucket, ...extra] = args;
  requireValue(directory && bucket && extra.length === 0, 'usage: find_host_release RELEASE_DIR BUCKET');
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  const ref = publishedRelease(directory, bucket, deployEnvironment().name);
  if (ref) console.log(JSON.stringify(ref, null, 2));
}

export function publishHostRelease(args: string[]): void {
  const [directory, bucket, ...extra] = args;
  requireValue(directory && bucket && extra.length === 0, 'usage: publish_host_release RELEASE_DIR BUCKET');
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  const read = (name: string): unknown => parseJson(readFileSync(path.join(directory, name)), name);
  const environment = deployEnvironment().name;
  const published = publishedRelease(directory, bucket, environment);
  if (published) {
    console.log(JSON.stringify(published, null, 2));
    return;
  }
  const eif = parseCatalogRef(read('eif-ref.json'), environment, 'artifacts/host/eif/');
  const bundles = record(read('bundle-receipt.json'), 'host bundle receipt');
  const sourceCommit = cleanCommit();
  requireValue(
    readFileSync(path.join(directory, '../enclave-release/first/source.commit'), 'utf8').trim() === sourceCommit,
    'EIF source differs from checkout',
  );
  requireValue(bundles.sourceCommit === sourceCommit, 'bundles source differs from checkout');
  const host: HostRelease = parseHostRelease(
    {
      environment,
      hostReleaseId: readFileSync(path.join(directory, 'enclave-id'), 'utf8').trim(),
      sourceCommit,
      builder: read('../enclave-release/first/builder.json'),
      dockerImageId: readFileSync(path.join(directory, '../enclave-release/first/image.id'), 'utf8').trim(),
      eif,
      measurements: read('../enclave-release/first/measurements.json'),
      hostRuntimeBundle: bundles.hostRuntimeBundle,
      proxyBundle: bundles.proxyBundle,
    },
    environment,
  );
  const built = path.join(directory, '../enclave-release/first/oxide.eif');
  requireValue(fileSha256(built) === host.eif.sha256, 'EIF reference differs from built bytes');
  requireValue(
    fileSha256(path.join(directory, 'host-runtime.tar.gz')) === host.hostRuntimeBundle.sha256,
    'host runtime reference differs from built bytes',
  );
  requireValue(
    fileSha256(path.join(directory, 'proxy.bundle')) === host.proxyBundle.sha256,
    'proxy reference differs from built bytes',
  );
  const output = path.join(directory, 'host-release.json');
  const bytes = Buffer.from(`${JSON.stringify(host, null, 2)}\n`);
  if (existsSync(output)) {
    requireValue(readFileSync(output).equals(bytes), 'existing host release candidate differs from inputs');
  } else {
    writeFileSync(output, bytes, { flag: 'wx' });
  }
  const ref = publishCatalogJson(bucket, environment, `deployments/host/${host.hostReleaseId}`, host);
  writeCatalogPointer(bucket, environment, releasePointer(host.hostReleaseId), ref, undefined);
  console.log(JSON.stringify(ref, null, 2));
}
