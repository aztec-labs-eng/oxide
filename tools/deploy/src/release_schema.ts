import { address, bytes32, hex40, hex64, hex96, record, requireValue, stringField } from './lib/commands.js';

export type ObjectRef = { bucket: string; key: string; versionId: string; sha256: string };
export type ReleaseLock = {
  schemaVersion: 2;
  environment: string;
  enclaveId: string;
  manifest: ObjectRef;
  hostRuntimeBundle: ObjectRef;
  proxyBundle: ObjectRef;
  amiId: string;
};
export type Measurements = { PCR0: string; PCR1: string; PCR2: string };
export type BridgeContext = { PORTAL_ADDRESS: string; L1_CHAIN_ID: string; L2_TOKEN_ADDRESS: string; ROLLUP_VERSION: string };
export type ReleaseManifest = {
  schemaVersion: 1;
  sourceCommit: string;
  eifSha256: string;
  eifObjectKey: string;
  measurements: Measurements;
  bridgeContext: BridgeContext;
};

export const bucketPattern = /^[a-z0-9][a-z0-9.-]+$/;
export const keyPattern = /^[A-Za-z0-9!_.*'()/+-]+$/;

export function parseMeasurements(value: unknown): Measurements {
  const m = record(value, 'measurements');
  return {
    PCR0: stringField(m.PCR0, 'PCR0', hex96),
    PCR1: stringField(m.PCR1, 'PCR1', hex96),
    PCR2: stringField(m.PCR2, 'PCR2', hex96),
  };
}

export function parseBridgeContext(value: unknown): BridgeContext {
  const c = record(value, 'bridgeContext');
  return {
    PORTAL_ADDRESS: stringField(c.PORTAL_ADDRESS, 'PORTAL_ADDRESS', address),
    L1_CHAIN_ID: stringField(c.L1_CHAIN_ID, 'L1_CHAIN_ID', /^[1-9][0-9]*$/),
    L2_TOKEN_ADDRESS: stringField(c.L2_TOKEN_ADDRESS, 'L2_TOKEN_ADDRESS', bytes32),
    ROLLUP_VERSION: stringField(c.ROLLUP_VERSION, 'ROLLUP_VERSION', /^(0|[1-9][0-9]*)$/),
  };
}

export function parseManifest(value: unknown, key?: string): ReleaseManifest {
  const m = record(value, 'release.json');
  requireValue(m.schemaVersion === 1, 'unsupported release.json schema');
  const sourceCommit = stringField(m.sourceCommit, 'sourceCommit', hex40);
  const eifSha256 = stringField(m.eifSha256, 'eifSha256', hex64);
  const eifObjectKey = stringField(m.eifObjectKey, 'eifObjectKey');
  const prefix = `artifacts/enclave/${sourceCommit}/${eifSha256}/`;
  requireValue(eifObjectKey === `${prefix}oxide.eif`, 'invalid eifObjectKey');
  if (key !== undefined) requireValue(key === `${prefix}release.json`, 'manifest S3 key disagrees with source commit and EIF SHA256');
  return { schemaVersion: 1, sourceCommit, eifSha256, eifObjectKey,
    measurements: parseMeasurements(m.measurements), bridgeContext: parseBridgeContext(m.bridgeContext) };
}

export function parseObjectRef(value: unknown, name: string): ObjectRef {
  const r = record(value, name);
  const versionId = stringField(r.versionId, `${name}.versionId`, /^\S+$/);
  requireValue(versionId !== 'null', `invalid ${name}.versionId`);
  return {
    bucket: stringField(r.bucket, `${name}.bucket`, bucketPattern),
    key: stringField(r.key, `${name}.key`, keyPattern),
    versionId,
    sha256: stringField(r.sha256, `${name}.sha256`, hex64),
  };
}

export function parseBundleReceipt(value: unknown): { sourceCommit: string; hostRuntimeBundle: ObjectRef; proxyBundle: ObjectRef } {
  const r = record(value, 'bundle receipt');
  return {
    sourceCommit: stringField(r.sourceCommit, 'sourceCommit', hex40),
    hostRuntimeBundle: parseObjectRef(r.hostRuntimeBundle, 'hostRuntimeBundle'),
    proxyBundle: parseObjectRef(r.proxyBundle, 'proxyBundle'),
  };
}

export function parseReleaseLock(value: unknown): ReleaseLock {
  const r = record(value, 'TEE release lock');
  requireValue(r.schemaVersion === 2, 'unsupported TEE release lock schema');
  const environment = stringField(r.environment, 'environment', /^[a-z][a-z0-9-]*[a-z0-9]$/);
  const enclaveId = stringField(r.enclaveId, 'enclaveId', /^enc-[a-z0-9-]{1,27}$/);
  requireValue(enclaveId.startsWith(`enc-${environment}-`), 'enclaveId differs from environment');
  return {
    schemaVersion: 2,
    environment,
    enclaveId,
    manifest: parseObjectRef(r.manifest, 'manifest'),
    hostRuntimeBundle: parseObjectRef(r.hostRuntimeBundle, 'hostRuntimeBundle'),
    proxyBundle: parseObjectRef(r.proxyBundle, 'proxyBundle'),
    amiId: stringField(r.amiId, 'amiId', /^ami-[a-fA-F0-9]+$/),
  };
}
