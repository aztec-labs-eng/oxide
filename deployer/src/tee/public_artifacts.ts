import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createPublicClient, http, keccak256, type Address, type Hex } from 'viem';

import { type BridgeFactoryRecord, readBridgeFactory } from '../bridge_factory/bridge_factory_receipt.js';
import { address, bytes32, hex40, hex64, hex96, parseJson, record, requireValue, run, stringField } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { bucketPattern } from '../lib/release_schema.js';
import { type CatalogRef, catalogPath, fetchCatalogJson, fileSha256, parseCatalogRef, sha256 } from '../lib/s3_catalog_store.js';
import { s3Store } from '../lib/unit_record.js';
import { parseHostRelease, type HostRelease } from './host_release.js';

const publicRoot = 'tee/v1';
const schemaVersion = 2;
const accountPattern = /^[0-9]{12}$/;
const regionPattern = /^[a-z]{2}-[a-z]+-[0-9]$/;
// keccak256 of the 48 zero bytes that a Nitro enclave in debug mode reports as PCR0.
const debugPcr0Hash = '0xc980e59163ce244bb4bb6211f48c7b46f88a4f40943e84eb99bdc41e129bd293';
const registryAbi = [
  { type: 'function', name: 'PCR0_HASH', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }] },
  { type: 'function', name: 'ROLLUP_VERSION', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
] as const;

export type PublicBlob = { path: string; sha256: string; filename: string };
// What a TeeRegistry verification reads. A bridge factory record has it, and so does a public manifest.
export type RegistryFacts = {
  l1ChainId: number;
  l1GenesisHash: string;
  address: string;
  rollup: string;
  rollupVersion: string;
  pcr0Hash: string;
  deployment: { blockNumber: string; codeHash: string };
};
export type PublicTeeManifest = {
  schemaVersion: 2;
  teeRegistry: RegistryFacts;
  measurements: HostRelease['measurements'];
  artifacts: { eif: PublicBlob; hostRuntime: PublicBlob; proxy: PublicBlob };
  build: { sourceCommit: string; dockerImageId: string; builder: Record<string, unknown> };
};
export type PublicTeeDiscovery = {
  schemaVersion: 2;
  teeRegistry: { l1ChainId: number; l1GenesisHash: string; address: string };
  pcr0Hash: string;
  manifest: { path: string; sha256: string };
};

const jsonBytes = (value: unknown): Buffer => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const lower = (value: string): string => value.toLowerCase();
const blob = (digest: string, filename: string): PublicBlob => ({
  path: `${publicRoot}/blobs/${digest}`, sha256: digest, filename,
});

// The value TeeRegistry.PCR0_HASH holds for an enclave measured as `pcr0`. A debug enclave is refused.
export function pcr0Hash(pcr0: string): Hex {
  requireValue(hex96.test(pcr0), 'invalid raw PCR0');
  const hash = keccak256(`0x${pcr0}`);
  requireValue(hash !== debugPcr0Hash, 'Nitro debug-mode PCR0 cannot be published');
  return hash;
}

// The registry facts of a bridge factory record.
export function factoryRegistry(factory: BridgeFactoryRecord): RegistryFacts {
  return {
    l1ChainId: factory.l1ChainId,
    l1GenesisHash: lower(factory.l1GenesisHash),
    address: lower(factory.teeRegistry),
    rollup: lower(factory.rollup),
    rollupVersion: factory.rollupVersion,
    pcr0Hash: lower(factory.pcr0Hash),
    deployment: {
      blockNumber: factory.teeRegistryDeployment.blockNumber,
      codeHash: lower(factory.teeRegistryDeployment.codeHash),
    },
  };
}

export function publicTeeRelease(host: HostRelease, registry: RegistryFacts): {
  manifest: PublicTeeManifest; manifestBytes: Buffer; discovery: PublicTeeDiscovery; discoveryBytes: Buffer;
} {
  requireValue(lower(pcr0Hash(host.measurements.PCR0)) === lower(registry.pcr0Hash),
    'host release PCR0 differs from the TeeRegistry PCR0');
  const manifest: PublicTeeManifest = {
    schemaVersion,
    teeRegistry: registry,
    measurements: host.measurements,
    artifacts: {
      eif: blob(host.eif.sha256, 'oxide.eif'),
      hostRuntime: blob(host.hostRuntimeBundle.sha256, 'host-runtime.tar.gz'),
      proxy: blob(host.proxyBundle.sha256, 'proxy.bundle'),
    },
    build: { sourceCommit: host.sourceCommit, dockerImageId: host.dockerImageId, builder: host.builder },
  };
  const manifestBytes = jsonBytes(manifest);
  const discovery: PublicTeeDiscovery = {
    schemaVersion,
    teeRegistry: {
      l1ChainId: registry.l1ChainId,
      l1GenesisHash: registry.l1GenesisHash,
      address: registry.address,
    },
    pcr0Hash: registry.pcr0Hash,
    manifest: { path: `${publicRoot}/releases/${sha256(manifestBytes)}.json`, sha256: sha256(manifestBytes) },
  };
  return { manifest, manifestBytes, discovery, discoveryBytes: jsonBytes(discovery) };
}

// A TeeRegistry has one discovery document: the release whose enclave it accepts.
export function discoveryPath(discovery: Pick<PublicTeeDiscovery, 'teeRegistry'>): string {
  const { l1ChainId } = discovery.teeRegistry;
  requireValue(Number.isSafeInteger(l1ChainId) && l1ChainId > 0, 'invalid L1 chain ID');
  const registry = stringField(discovery.teeRegistry.address, 'TeeRegistry address', address).toLowerCase();
  return `${publicRoot}/registries/${l1ChainId}/${registry}/release.json`;
}

// Fails unless the TeeRegistry at `registry.address` is the deployed contract the facts describe, at a finalized block.
// Registration on it is permissionless, so its PCR0 hash is the only approval an enclave needs.
export async function verifyPublicTeeRegistry(registry: RegistryFacts, rpcUrl: string): Promise<void> {
  requireValue(/^https?:\/\//.test(rpcUrl), 'invalid L1 RPC URL');
  const client = createPublicClient({ transport: http(rpcUrl) });
  const target = registry.address as Address;
  const chainId = await client.getChainId();
  requireValue(chainId === registry.l1ChainId, 'L1 chain differs from the TeeRegistry record');
  const genesis = await client.getBlock({ blockNumber: 0n });
  requireValue(lower(genesis.hash!) === lower(registry.l1GenesisHash), 'L1 genesis differs from the TeeRegistry record');
  const finalized = await client.getBlock({ blockTag: 'finalized' });
  requireValue(finalized.number !== null, 'L1 RPC did not return a finalized block');
  const blockNumber = finalized.number;
  requireValue(BigInt(registry.deployment.blockNumber) <= blockNumber, 'TeeRegistry deployment is not finalized');
  const code = await client.getBytecode({ address: target, blockNumber });
  requireValue(code && lower(keccak256(code)) === lower(registry.deployment.codeHash),
    'TeeRegistry code differs from its deployment proof');
  const [hash, version] = await Promise.all([
    client.readContract({ address: target, abi: registryAbi, functionName: 'PCR0_HASH', blockNumber }),
    client.readContract({ address: target, abi: registryAbi, functionName: 'ROLLUP_VERSION', blockNumber }),
  ]);
  requireValue(lower(hash) === lower(registry.pcr0Hash), 'TeeRegistry PCR0 hash differs from the release');
  requireValue(String(version) === registry.rollupVersion, 'TeeRegistry rollup version differs from the record');
}

// Fails unless nitro-cli measures the EIF file as the release records it.
export function requireEifMeasurements(file: string, expected: HostRelease['measurements']): void {
  const description = record(parseJson(run('nitro-cli', ['describe-eif', '--eif-path', file]).stdout,
    'Nitro EIF description'), 'Nitro EIF description');
  const measurements = record(description.Measurements, 'Nitro EIF measurements');
  for (const pcr of ['PCR0', 'PCR1', 'PCR2'] as const) {
    requireValue(lower(String(measurements[pcr])) === lower(expected[pcr]), `EIF ${pcr} differs from the release`);
  }
}

function requireSourceAccount(expected: string): void {
  const actual = run('aws', ['sts', 'get-caller-identity', '--query', 'Account', '--output', 'text']).stdout.trim();
  requireValue(actual === expected, `AWS account ${actual} is not source account ${expected}`);
}

function fetchPrivateFile(bucket: string, region: string, ref: CatalogRef, destination: string): void {
  if (!existsSync(destination)) {
    run('aws', ['s3api', 'get-object', '--bucket', bucket, '--key', ref.path,
      '--region', region, '--no-cli-pager', destination]);
  }
  requireValue(fileSha256(destination) === ref.sha256, `catalog SHA256 mismatch: ${ref.path}`);
}

// prepare_public_tee_artifacts FACTORY_REF_JSON HOST_REF_JSON SOURCE_BUCKET L1_RPC_URL OUTPUT_DIR: stages the public
// release of a host release for the TeeRegistry of a bridge factory. The host release must have the PCR0 that the
// registry accepts; it need not be the release the factory was deployed with, so newer host bundles can be published.
export async function preparePublicTeeArtifacts(args: string[]): Promise<void> {
  const [factoryFile, hostFile, sourceBucket, rpcUrl, outputDirectory, ...extra] = args;
  requireValue(factoryFile && hostFile && sourceBucket && rpcUrl && outputDirectory && extra.length === 0,
    'usage: prepare_public_tee_artifacts FACTORY_REF_JSON HOST_REF_JSON SOURCE_BUCKET L1_RPC_URL OUTPUT_DIR');
  requireValue(bucketPattern.test(sourceBucket), 'invalid source releases bucket');
  const environment = deployEnvironment();
  requireSourceAccount(environment.accountId);
  const factory = readBridgeFactory(s3Store(sourceBucket, environment.name),
    parseJson(readFileSync(factoryFile), factoryFile));
  const hostRef = parseCatalogRef(parseJson(readFileSync(hostFile), hostFile), environment.name, 'deployments/host/');
  const host = parseHostRelease(fetchCatalogJson(sourceBucket, hostRef), environment.name);
  requireValue(hostRef.path === catalogPath(environment.name,
    `deployments/host/${host.hostReleaseId}/${hostRef.sha256}.json`), 'invalid host release path');
  // An imported release is already public.
  requireValue(!host.publicRelease, 'host release was imported from the public registry');
  const registry = factoryRegistry(factory);
  const release = publicTeeRelease(host, registry);
  await verifyPublicTeeRegistry(registry, rpcUrl);

  const output = path.resolve(outputDirectory);
  mkdirSync(output);
  const blobsDirectory = path.join(output, 'blobs');
  mkdirSync(blobsDirectory);
  for (const ref of [host.eif, host.hostRuntimeBundle, host.proxyBundle]) {
    fetchPrivateFile(sourceBucket, environment.region, ref, path.join(blobsDirectory, ref.sha256));
  }
  requireEifMeasurements(path.join(blobsDirectory, host.eif.sha256), host.measurements);

  writeFileSync(path.join(output, 'manifest.json'), release.manifestBytes, { flag: 'wx' });
  writeFileSync(path.join(output, 'release.json'), release.discoveryBytes, { flag: 'wx' });
  console.log(JSON.stringify({ discoveryPath: discoveryPath(release.discovery), ...release.discovery }, null, 2));
}

function expectedBlob(value: unknown, filename: string): PublicBlob {
  const item = record(value, filename);
  const digest = stringField(item.sha256, `${filename} SHA256`, hex64);
  requireValue(item.path === `${publicRoot}/blobs/${digest}` && item.filename === filename,
    `invalid public ${filename} reference`);
  return { path: item.path, sha256: digest, filename };
}

export function checkPublicTeeStage(directory: string): {
  manifestBytes: Buffer; discoveryBytes: Buffer; manifest: PublicTeeManifest;
  discovery: PublicTeeDiscovery; blobs: PublicBlob[];
} {
  const manifestBytes = readFileSync(path.join(directory, 'manifest.json'));
  const discoveryBytes = readFileSync(path.join(directory, 'release.json'));
  const manifest = record(parseJson(manifestBytes, 'manifest.json'), 'public TEE manifest');
  const discovery = record(parseJson(discoveryBytes, 'release.json'), 'public TEE discovery');
  requireValue(manifest.schemaVersion === schemaVersion && discovery.schemaVersion === schemaVersion,
    'unsupported public TEE schema');
  const registry = record(manifest.teeRegistry, 'manifest TeeRegistry');
  const deployment = record(registry.deployment, 'manifest TeeRegistry deployment');
  const discoveryRegistry = record(discovery.teeRegistry, 'discovery TeeRegistry');
  requireValue(Number.isSafeInteger(registry.l1ChainId) && Number(registry.l1ChainId) > 0, 'invalid TeeRegistry chain ID');
  requireValue(bytes32.test(String(registry.l1GenesisHash)) && address.test(String(registry.address)) &&
    address.test(String(registry.rollup)) && /^(0|[1-9][0-9]*)$/.test(String(registry.rollupVersion)) &&
    bytes32.test(String(registry.pcr0Hash)) && bytes32.test(String(deployment.codeHash)) &&
    /^[1-9][0-9]*$/.test(String(deployment.blockNumber)), 'invalid TeeRegistry identity');
  requireValue(discoveryRegistry.l1ChainId === registry.l1ChainId &&
    discoveryRegistry.l1GenesisHash === registry.l1GenesisHash && discoveryRegistry.address === registry.address &&
    discovery.pcr0Hash === registry.pcr0Hash, 'discovery TeeRegistry differs from manifest');
  const measurements = record(manifest.measurements, 'measurements');
  requireValue(['PCR0', 'PCR1', 'PCR2'].every(pcr => hex96.test(String(measurements[pcr]))),
    'invalid EIF measurements');
  const build = record(manifest.build, 'manifest build');
  requireValue(hex40.test(String(build.sourceCommit)) && /^sha256:[a-f0-9]{64}$/.test(String(build.dockerImageId)),
    'invalid build provenance');
  record(build.builder, 'manifest builder');
  requireValue(lower(String(registry.pcr0Hash)) === lower(pcr0Hash(String(measurements.PCR0))),
    'TeeRegistry PCR0 hash differs from manifest measurements');
  const ref = record(discovery.manifest, 'discovery manifest');
  const digest = sha256(manifestBytes);
  requireValue(ref.path === `${publicRoot}/releases/${digest}.json` && ref.sha256 === digest,
    'discovery manifest reference differs from manifest bytes');
  const artifacts = record(manifest.artifacts, 'manifest artifacts');
  const blobs = [
    expectedBlob(artifacts.eif, 'oxide.eif'),
    expectedBlob(artifacts.hostRuntime, 'host-runtime.tar.gz'),
    expectedBlob(artifacts.proxy, 'proxy.bundle'),
  ];
  for (const item of blobs) {
    requireValue(fileSha256(path.join(directory, 'blobs', item.sha256)) === item.sha256,
      `staged ${item.filename} SHA256 mismatch`);
  }
  return {
    manifestBytes, discoveryBytes, manifest: manifest as PublicTeeManifest,
    discovery: discovery as PublicTeeDiscovery, blobs,
  };
}

function putImmutable(bucket: string, region: string, key: string, file: string, contentType: string,
  cacheControl: string): void {
  const digest = fileSha256(file);
  const result = run('aws', ['s3api', 'put-object', '--bucket', bucket, '--key', key, '--body', file,
    '--content-type', contentType, '--cache-control', cacheControl,
    '--checksum-sha256', Buffer.from(digest, 'hex').toString('base64'), '--if-none-match', '*',
    '--region', region, '--no-cli-pager'], { allowFailure: true });
  if (result.error) throw result.error;
  requireValue(result.status === 0 || /PreconditionFailed|412/.test(result.stderr),
    `cannot publish ${key}: ${result.stderr.trim()}`);
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'oxide-public-tee-readback-'));
  try {
    const downloaded = path.join(temporary, 'object');
    run('aws', ['s3api', 'get-object', '--bucket', bucket, '--key', key, '--region', region,
      '--no-cli-pager', downloaded]);
    if (key.endsWith('/release.json')) {
      requireValue(readFileSync(downloaded).equals(readFileSync(file)), 'TeeRegistry release document already names another release');
    } else {
      requireValue(fileSha256(downloaded) === digest, `public registry object differs: ${key}`);
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export function publishPublicTeeArtifacts(args: string[]): void {
  const [stageDirectory, bucket, region, accountId, ...extra] = args;
  requireValue(stageDirectory && bucket && region && accountId && extra.length === 0,
    'usage: publish_public_tee_artifacts STAGE_DIR PUBLIC_BUCKET PUBLIC_REGION PUBLIC_ACCOUNT_ID');
  requireValue(bucketPattern.test(bucket) && regionPattern.test(region) && accountPattern.test(accountId),
    'invalid public registry destination');
  requireSourceAccount(accountId);
  const stage = checkPublicTeeStage(stageDirectory);
  const directory = path.resolve(stageDirectory);
  for (const item of new Map(stage.blobs.map(item => [item.sha256, item])).values()) {
    putImmutable(bucket, region, item.path, path.join(directory, 'blobs', item.sha256),
      'application/octet-stream', 'public, max-age=31536000, immutable');
  }
  const manifestPath = stage.discovery.manifest.path;
  putImmutable(bucket, region, manifestPath, path.join(directory, 'manifest.json'),
    'application/json', 'public, max-age=31536000, immutable');
  putImmutable(bucket, region, discoveryPath(stage.discovery), path.join(directory, 'release.json'),
    'application/json', 'no-cache, max-age=0');
  console.log(JSON.stringify({ discoveryPath: discoveryPath(stage.discovery), ...stage.discovery }, null, 2));
}
