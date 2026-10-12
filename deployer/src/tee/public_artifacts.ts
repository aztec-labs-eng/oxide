import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getContractClassFromArtifact } from '@aztec/stdlib/contract';
import { loadContractArtifact, type NoirCompiledContract } from '@aztec/aztec.js/abi';
import { createPublicClient, http, keccak256, type Address, type Hex } from 'viem';

import { readBridge, type BridgeReceipt } from '../bridge/bridge_receipt.js';
import { address, bytes32, hex40, hex64, hex96, parseJson, record, requireValue, run, stringField } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { bucketPattern } from '../lib/release_schema.js';
import { type CatalogRef, catalogPath, fetchCatalogJson, fileSha256, parseCatalogRef, sha256 } from '../lib/s3_catalog_store.js';
import { s3Store } from '../lib/unit_record.js';
import { parseHostRelease, requireHostBridge, type HostRelease } from './host_release.js';

const publicRoot = 'tee/v1';
const accountPattern = /^[0-9]{12}$/;
const regionPattern = /^[a-z]{2}-[a-z]+-[0-9]$/;
const zeroAddress = `0x${'0'.repeat(40)}`;
const approvalEvent = {
  type: 'event', name: 'TEEPcr0Approved',
  inputs: [{ name: 'pcr0Hash', type: 'bytes32', indexed: true }],
} as const;
const portalAbi = [
  { type: 'function', name: 'owner', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'ROLLUP', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'ROLLUP_VERSION', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: '$initialized', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { type: 'function', name: '$l2Portal', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }] },
  { type: 'function', name: '$approvedTeePcr0', stateMutability: 'view',
    inputs: [{ type: 'bytes32' }], outputs: [{ type: 'bool' }] },
] as const;

export type PublicBlob = { path: string; sha256: string; filename: string };
export type PublicTeeManifest = {
  schemaVersion: 1;
  bridge: {
    l1ChainId: number; l1GenesisHash: string; portal: string; portalCodeHash: string;
    portalDeploymentBlock: string; rollup: string; rollupVersion: string;
    l2Token: { address: string; classId: string };
  };
  measurements: HostRelease['measurements'];
  artifacts: { eif: PublicBlob; hostRuntime: PublicBlob; proxy: PublicBlob; l2TokenContract: PublicBlob };
  build: { sourceCommit: string; dockerImageId: string; builder: Record<string, unknown> };
};
export type PublicTeeDiscovery = {
  schemaVersion: 1;
  bridge: { l1ChainId: number; l1GenesisHash: string; portal: string };
  approvedPcr0Hash: string;
  manifest: { path: string; sha256: string };
};

const jsonBytes = (value: unknown): Buffer => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const lower = (value: string): string => value.toLowerCase();
const blob = (digest: string, filename: string): PublicBlob => ({
  path: `${publicRoot}/blobs/${digest}`, sha256: digest, filename,
});

export function pcr0ApprovalHash(pcr0: string): Hex {
  requireValue(/^[a-fA-F0-9]{96}$/.test(pcr0), 'invalid raw PCR0');
  return keccak256(`0x${pcr0}`);
}

export function publicTeeRelease(host: HostRelease, bridge: BridgeReceipt): {
  manifest: PublicTeeManifest; manifestBytes: Buffer; discovery: PublicTeeDiscovery; discoveryBytes: Buffer;
} {
  const manifest: PublicTeeManifest = {
    schemaVersion: 1,
    bridge: {
      l1ChainId: bridge.l1ChainId,
      l1GenesisHash: lower(bridge.l1GenesisHash),
      portal: lower(bridge.portal),
      portalCodeHash: lower(bridge.portalDeployment.codeHash),
      portalDeploymentBlock: bridge.portalDeployment.blockNumber,
      rollup: lower(bridge.rollup),
      rollupVersion: bridge.rollupVersion,
      l2Token: { address: lower(bridge.token), classId: lower(bridge.l2Artifact.classId) },
    },
    measurements: host.measurements,
    artifacts: {
      eif: blob(host.eif.sha256, 'oxide.eif'),
      hostRuntime: blob(host.hostRuntimeBundle.sha256, 'host-runtime.tar.gz'),
      proxy: blob(host.proxyBundle.sha256, 'proxy.bundle'),
      l2TokenContract: blob(bridge.l2Artifact.sha256, 'OxideToken.json'),
    },
    build: { sourceCommit: host.sourceCommit, dockerImageId: host.dockerImageId, builder: host.builder },
  };
  const manifestBytes = jsonBytes(manifest);
  const discovery: PublicTeeDiscovery = {
    schemaVersion: 1,
    bridge: {
      l1ChainId: manifest.bridge.l1ChainId,
      l1GenesisHash: manifest.bridge.l1GenesisHash,
      portal: manifest.bridge.portal,
    },
    approvedPcr0Hash: pcr0ApprovalHash(manifest.measurements.PCR0),
    manifest: { path: `${publicRoot}/releases/${sha256(manifestBytes)}.json`, sha256: sha256(manifestBytes) },
  };
  return { manifest, manifestBytes, discovery, discoveryBytes: jsonBytes(discovery) };
}

export function discoveryPath(discovery: PublicTeeDiscovery): string {
  requireValue(Number.isSafeInteger(discovery.bridge.l1ChainId) && discovery.bridge.l1ChainId > 0, 'invalid L1 chain ID');
  const portal = stringField(discovery.bridge.portal, 'Portal address', address).toLowerCase();
  return `${publicRoot}/bridges/${discovery.bridge.l1ChainId}/${portal}/release.json`;
}

export function requireSingleApprovedPcr0(hashes: readonly string[], expected: string): void {
  requireValue(bytes32.test(expected), 'invalid approved PCR0 hash');
  requireValue(hashes.length > 0, 'Portal has no PCR0 approval event');
  requireValue(hashes.every(hash => lower(hash) === lower(expected)), 'Portal approved another PCR0 before renunciation');
}

// What Portal verification reads of a bridge. A bridge receipt has it, and so does a public manifest.
export type PortalFacts = Pick<BridgeReceipt, 'l1ChainId' | 'l1GenesisHash' | 'portal' | 'rollup' | 'rollupVersion' | 'token'> & {
  portalDeployment: { blockNumber: string; codeHash: string };
};

export async function verifyPublicTeePortal(bridge: PortalFacts, pcr0Hash: Hex, rpcUrl: string): Promise<void> {
  requireValue(/^https?:\/\//.test(rpcUrl), 'invalid L1 RPC URL');
  const client = createPublicClient({ transport: http(rpcUrl) });
  const portal = bridge.portal as Address;
  const chainId = await client.getChainId();
  requireValue(chainId === bridge.l1ChainId, 'L1 chain differs from bridge receipt');
  const genesis = await client.getBlock({ blockNumber: 0n });
  requireValue(lower(genesis.hash!) === lower(bridge.l1GenesisHash), 'L1 genesis differs from bridge receipt');
  const finalized = await client.getBlock({ blockTag: 'finalized' });
  requireValue(finalized.number !== null, 'L1 RPC did not return a finalized block');
  const blockNumber = finalized.number;
  const code = await client.getBytecode({ address: portal, blockNumber });
  requireValue(code && lower(keccak256(code)) === lower(bridge.portalDeployment.codeHash),
    'Portal code differs from bridge deployment proof');
  const read = (functionName: (typeof portalAbi)[number]['name'], args?: readonly [Hex]) =>
    client.readContract({ address: portal, abi: portalAbi, functionName, args, blockNumber });
  const [owner, rollup, version, initialized, token, approved] = await Promise.all([
    read('owner'), read('ROLLUP'), read('ROLLUP_VERSION'), read('$initialized'), read('$l2Portal'),
    read('$approvedTeePcr0', [pcr0Hash]),
  ]);
  requireValue(lower(String(owner)) === zeroAddress, 'Portal ownership has not been renounced');
  requireValue(lower(String(rollup)) === lower(bridge.rollup), 'Portal Rollup differs from bridge receipt');
  requireValue(String(version) === bridge.rollupVersion, 'Portal Rollup version differs from bridge receipt');
  requireValue(initialized === true, 'Portal is not initialized');
  requireValue(lower(String(token)) === lower(bridge.token), 'Portal L2 token differs from bridge receipt');
  requireValue(approved === true, 'Portal has not approved the release PCR0');

  const first = BigInt(bridge.portalDeployment.blockNumber);
  requireValue(first <= blockNumber, 'Portal deployment block is in the future');
  const hashes: string[] = [];
  // Bound each request so RPC providers can serve a long approval history in smaller ranges.
  for (let fromBlock = first; fromBlock <= blockNumber; fromBlock += 2_000n) {
    const toBlock = fromBlock + 1_999n < blockNumber ? fromBlock + 1_999n : blockNumber;
    const logs = await client.getLogs({ address: portal, event: approvalEvent, fromBlock, toBlock });
    for (const log of logs) {
      requireValue(log.args.pcr0Hash, 'malformed Portal PCR0 approval event');
      hashes.push(log.args.pcr0Hash);
    }
  }
  requireSingleApprovedPcr0(hashes, pcr0Hash);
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

// Fails unless the bytes are an OxideToken artifact of the bridge's token class.
export async function requireTokenArtifact(bytes: Buffer, classId: string): Promise<void> {
  const artifact = loadContractArtifact(parseJson(bytes, 'OxideToken.json') as NoirCompiledContract);
  requireValue(artifact.name === 'OxideToken', 'L2 artifact is not OxideToken');
  const actual = (await getContractClassFromArtifact(artifact)).id.toString();
  requireValue(lower(actual) === lower(classId), 'L2 token artifact class differs from the bridge');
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

export async function preparePublicTeeArtifacts(args: string[]): Promise<void> {
  const [referenceFile, sourceBucket, rpcUrl, outputDirectory, ...extra] = args;
  requireValue(referenceFile && sourceBucket && rpcUrl && outputDirectory && extra.length === 0,
    'usage: prepare_public_tee_artifacts HOST_REF_JSON SOURCE_BUCKET L1_RPC_URL OUTPUT_DIR');
  requireValue(bucketPattern.test(sourceBucket), 'invalid source releases bucket');
  const environment = deployEnvironment();
  requireSourceAccount(environment.accountId);
  const hostRef = parseCatalogRef(parseJson(readFileSync(referenceFile), referenceFile), environment.name, 'deployments/host/');
  const host = parseHostRelease(fetchCatalogJson(sourceBucket, hostRef), environment.name);
  requireValue(hostRef.path === catalogPath(environment.name,
    `deployments/host/${host.hostReleaseId}/${hostRef.sha256}.json`), 'invalid host release path');
  // An imported release is already public.
  requireValue(host.requires.bridge, 'host release was imported from the public registry');
  const bridgeRef = host.requires.bridge.ref;
  const bridge = readBridge(s3Store(sourceBucket, environment.name), bridgeRef);
  requireHostBridge(host, bridge, bridgeRef);
  const tokenRef = parseCatalogRef(bridge.l2Artifact, environment.name, 'artifacts/contracts/l2-token/');
  const release = publicTeeRelease(host, bridge);
  await verifyPublicTeePortal(bridge, release.discovery.approvedPcr0Hash as Hex, rpcUrl);

  const output = path.resolve(outputDirectory);
  mkdirSync(output);
  const blobsDirectory = path.join(output, 'blobs');
  mkdirSync(blobsDirectory);
  for (const ref of [host.eif, host.hostRuntimeBundle, host.proxyBundle, tokenRef]) {
    fetchPrivateFile(sourceBucket, environment.region, ref, path.join(blobsDirectory, ref.sha256));
  }
  requireEifMeasurements(path.join(blobsDirectory, host.eif.sha256), host.measurements);
  await requireTokenArtifact(readFileSync(path.join(blobsDirectory, tokenRef.sha256)), bridge.l2Artifact.classId);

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
  requireValue(manifest.schemaVersion === 1 && discovery.schemaVersion === 1, 'unsupported public TEE schema');
  const bridge = record(manifest.bridge, 'manifest bridge');
  const discoveryBridge = record(discovery.bridge, 'discovery bridge');
  requireValue(Number.isSafeInteger(bridge.l1ChainId) && Number(bridge.l1ChainId) > 0, 'invalid bridge chain ID');
  requireValue(bytes32.test(String(bridge.l1GenesisHash)) && address.test(String(bridge.portal)) &&
    bytes32.test(String(bridge.portalCodeHash)) && address.test(String(bridge.rollup)) &&
    /^(0|[1-9][0-9]*)$/.test(String(bridge.rollupVersion)) &&
    /^[1-9][0-9]*$/.test(String(bridge.portalDeploymentBlock)), 'invalid bridge identity');
  const token = record(bridge.l2Token, 'manifest L2 token');
  requireValue(bytes32.test(String(token.address)) && bytes32.test(String(token.classId)), 'invalid L2 token identity');
  requireValue(discoveryBridge.l1ChainId === bridge.l1ChainId &&
    discoveryBridge.l1GenesisHash === bridge.l1GenesisHash && discoveryBridge.portal === bridge.portal,
    'discovery bridge differs from manifest');
  const measurements = record(manifest.measurements, 'measurements');
  requireValue(['PCR0', 'PCR1', 'PCR2'].every(pcr => hex96.test(String(measurements[pcr]))),
    'invalid EIF measurements');
  const build = record(manifest.build, 'manifest build');
  requireValue(hex40.test(String(build.sourceCommit)) && /^sha256:[a-f0-9]{64}$/.test(String(build.dockerImageId)),
    'invalid build provenance');
  record(build.builder, 'manifest builder');
  requireValue(discovery.approvedPcr0Hash === pcr0ApprovalHash(String(measurements.PCR0)),
    'discovery PCR0 hash differs from manifest');
  const ref = record(discovery.manifest, 'discovery manifest');
  const digest = sha256(manifestBytes);
  requireValue(ref.path === `${publicRoot}/releases/${digest}.json` && ref.sha256 === digest,
    'discovery manifest reference differs from manifest bytes');
  const artifacts = record(manifest.artifacts, 'manifest artifacts');
  const blobs = [
    expectedBlob(artifacts.eif, 'oxide.eif'),
    expectedBlob(artifacts.hostRuntime, 'host-runtime.tar.gz'),
    expectedBlob(artifacts.proxy, 'proxy.bundle'),
    expectedBlob(artifacts.l2TokenContract, 'OxideToken.json'),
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
      requireValue(readFileSync(downloaded).equals(readFileSync(file)), 'Portal release document already names another release');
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
