import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import {
  ENTRY_SCHEMA_VERSION,
  PRE_REGISTRY_SPLIT_PROTOCOL,
  RELAYER_PROTOCOL,
  RESOLVER_PROTOCOL,
} from '@oxide/oxide-lib/manifest_protocols.js';

import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import { GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import AjvDefault, { type ValidateFunction } from 'ajv';
import addFormatsDefault from 'ajv-formats';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { DeploymentEntry, DeploymentEnvManifest, SharedConfig } from './deployment_env_manifest.js';

/**
 * The `<deployment-env>.v4.json` document: `{ schemaVersion: "4", deployments: [Deployment…] }`, one self-contained
 * entry per portal. Entries are frozen facts: a republish can change provenance, the fleet fields, optional handles
 * and endpoints, never a chain handle; a new deployment appends one entry and changes no other entry; membership
 * means supported. `05-manifest` is the only writer; publishes are read-modify-write with no compare-and-swap, so
 * one operator publishes at a time per env.
 */

type AjvCtor = new (opts?: { allErrors?: boolean; strict?: boolean }) => {
  compile: (schema: unknown) => ValidateFunction;
};
const Ajv: AjvCtor = ((AjvDefault as { default?: unknown }).default ?? AjvDefault) as AjvCtor;
const addFormats: (ajv: unknown) => void = ((addFormatsDefault as { default?: unknown }).default ??
  addFormatsDefault) as (ajv: unknown) => void;

export { ENTRY_SCHEMA_VERSION };

export interface Protocols {
  relayer: string;
  resolver: string;
}

export type Deployment = Omit<SharedConfig, 'namePortal'> & {
  namePortal?: string;
  schemaVersion: typeof ENTRY_SCHEMA_VERSION;
  portal: string;
  label: string;
  deployedAt: string;
  updatedAt: string;
  gitSha: string;
  rollupVersion: string;
  protocols: Protocols;
  pool: string;
  l2Token: string;
  l2SipaBroadcaster: string;
  enclaveUrl: string;
  pcr0: string;
  frozenNotesRefundVerifier: string;
  frozenDepositRefundVerifier: string;
  unprocessedDepositRefundVerifier: string;
  frozenNotesRefundVkSha256: string;
  frozenDepositRefundVkSha256: string;
  unprocessedDepositRefundVkSha256: string;
  depositSubsidyManager: string;
  withdrawalSubsidyManager: string;
  operationExecutor: string;
  fpcFunder: string;
  fpcBeneficiary: string;
  fpcBeneficiarySalt: string;
  firstProverProofSubmitter?: string;
  relayerAddress?: string;
  swapEscrowFactory?: string;
  registrationController?: string;
};

export interface DeploymentEnvManifestV4 {
  schemaVersion: '4';
  deployments: Deployment[];
}

/** A v3 `shared` block as published: envs deployed before the registry split carry one `accountRegistry`; blocks published before the NamePortal carry no `namePortal`. */
export type PublishedSharedConfig = Omit<SharedConfig, 'nameRegistry' | 'accountMetadataRegistry' | 'namePortal'> &
  Partial<Pick<SharedConfig, 'nameRegistry' | 'accountMetadataRegistry' | 'namePortal'>> & { accountRegistry?: string };

/**
 * The env handles and the protocol versions a v4 entry gets from a published `shared` block. A pre-split block
 * (one `accountRegistry`) fills both registry fields with that address and marks the entry with the pre-split
 * protocol version, so a service built for the split registry refuses it.
 */
export function envHandlesFromShared(shared: PublishedSharedConfig): { handles: SharedConfig; protocols: Protocols } {
  const { accountRegistry, ...rest } = shared;
  if (isSentinel(rest.nameRegistry) !== isSentinel(rest.accountMetadataRegistry)) {
    throw new Error('shared block names one of nameRegistry / accountMetadataRegistry only');
  }
  if (!isSentinel(rest.nameRegistry) && !isSentinel(rest.accountMetadataRegistry)) {
    return {
      handles: rest as SharedConfig,
      protocols: { relayer: RELAYER_PROTOCOL, resolver: RESOLVER_PROTOCOL },
    };
  }
  if (!isSentinel(accountRegistry)) {
    return {
      handles: { ...rest, nameRegistry: accountRegistry, accountMetadataRegistry: accountRegistry } as SharedConfig,
      protocols: { relayer: PRE_REGISTRY_SPLIT_PROTOCOL, resolver: PRE_REGISTRY_SPLIT_PROTOCOL },
    };
  }
  throw new Error(
    'shared block has neither nameRegistry + accountMetadataRegistry nor accountRegistry (zero or empty)',
  );
}

export function emptyManifestV4(): DeploymentEnvManifestV4 {
  return { schemaVersion: '4', deployments: [] };
}

const FROZEN_FIELDS: readonly (keyof Deployment)[] = [
  'label',
  'pool',
  'l2Token',
  'l2SipaBroadcaster',
  'rollupVersion',
  'chainId',
  'depositSubsidyManager',
  'withdrawalSubsidyManager',
  'operationExecutor',
  'fpcFunder',
  'fpcBeneficiary',
  'fpcBeneficiarySalt',
  'frozenNotesRefundVerifier',
  'frozenDepositRefundVerifier',
  'unprocessedDepositRefundVerifier',
  'frozenNotesRefundVkSha256',
  'frozenDepositRefundVkSha256',
  'unprocessedDepositRefundVkSha256',
  'nameRegistry',
  'accountMetadataRegistry',
  'registrationController',
  'sipaFactory',
  'sipaResolver',
  'namePortal',
  'depositFeeStore',
  'token',
  'resolverProofVerifier',
  'zkTranscriptLib',
  'certManager',
  'nitroValidator',
  'accountFactory',
  'entryPoint',
  'paymaster',
  'ensDomain',
  'ensNode',
];

function normalize(value: unknown): unknown {
  return typeof value === 'string' && value.startsWith('0x') ? value.toLowerCase() : value;
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/** An empty string or the zero address is the schema's "not yet provisioned" sentinel, not a frozen fact. */
function isSentinel(value: unknown): boolean {
  return value === undefined || value === '' || normalize(value) === ZERO_ADDRESS;
}

function samePortal(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

const SCHEMA_PATH = '../generated/deployment-env-manifest-v4.schema.json';

interface SchemaDocument {
  definitions: Record<string, unknown>;
}

function loadSchema(): SchemaDocument {
  const base = path.dirname(fileURLToPath(import.meta.url));
  return JSON.parse(readFileSync(path.resolve(base, SCHEMA_PATH), 'utf8')) as SchemaDocument;
}

function newAjv(): { compile: (schema: unknown) => ValidateFunction } {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv;
}

function formatErrors(validate: ValidateFunction): string {
  return (validate.errors ?? []).map(e => `  - ${e.instancePath} ${e.message}`).join('\n');
}

export function loadValidatorV4(): ValidateFunction {
  return newAjv().compile(loadSchema());
}

let entryValidators: Map<string, ValidateFunction> | undefined;

function entryValidator(schemaVersion: string): ValidateFunction {
  if (!entryValidators) {
    const schema = loadSchema();
    entryValidators = new Map([[ENTRY_SCHEMA_VERSION, newAjv().compile(schema.definitions.deployment_1)]]);
  }
  const validate = entryValidators.get(schemaVersion);
  if (!validate) {
    throw unknownEntrySchema(schemaVersion);
  }
  return validate;
}

export function validateDeployment(entry: unknown): asserts entry is Deployment {
  const schemaVersion = String((entry as { schemaVersion?: unknown })?.schemaVersion);
  const validate = entryValidator(schemaVersion);
  if (!validate(entry)) {
    const portal = (entry as { portal?: string }).portal ?? '?';
    throw new Error(`entry ${portal} fails entry schema ${schemaVersion}:\n${formatErrors(validate)}`);
  }
}

export function validateManifestV4(doc: DeploymentEnvManifestV4): void {
  const validate = loadValidatorV4();
  if (!validate(doc)) {
    throw new Error(`v4 manifest fails schema validation:\n${formatErrors(validate)}`);
  }
  const portals = new Set<string>();
  const labels = new Map<string, string>();
  for (const d of doc.deployments) {
    const portal = d.portal.toLowerCase();
    if (portals.has(portal)) {
      throw new Error(`portal ${d.portal} is listed twice`);
    }
    portals.add(portal);
    const other = labels.get(d.label);
    if (other && !samePortal(other, d.portal)) {
      throw new Error(`label ${d.label} names two portals: ${other} and ${d.portal}`);
    }
    labels.set(d.label, d.portal);
  }
}

function unknownEntrySchema(schemaVersion: unknown): Error {
  return new Error(`no schema for entry schemaVersion "${String(schemaVersion)}"`);
}

export function upgradeEntry(entry: Deployment): Deployment {
  if (entry.schemaVersion === ENTRY_SCHEMA_VERSION) {
    return entry;
  }
  throw unknownEntrySchema(entry.schemaVersion);
}

export function upsertDeployment(
  doc: DeploymentEnvManifestV4,
  entry: Deployment,
  now: string,
): DeploymentEnvManifestV4 {
  const index = doc.deployments.findIndex(d => samePortal(d.portal, entry.portal));
  if (index === -1) {
    const clash = doc.deployments.find(d => d.label === entry.label);
    if (clash) {
      throw new Error(`label ${entry.label} already names portal ${clash.portal}; a new portal needs a new label`);
    }
    return { ...doc, deployments: [...doc.deployments, { ...entry, deployedAt: now, updatedAt: now }] };
  }
  const stored = upgradeEntry(doc.deployments[index]);
  for (const key of FROZEN_FIELDS) {
    if (!isSentinel(stored[key]) && normalize(stored[key]) !== normalize(entry[key])) {
      throw new Error(`${key} changed for portal ${stored.portal}; deploy under a new label`);
    }
  }
  const replaced = { ...entry, deployedAt: stored.deployedAt, updatedAt: now };
  return { ...doc, deployments: doc.deployments.map((d, i) => (i === index ? replaced : d)) };
}

export function removeDeployment(doc: DeploymentEnvManifestV4, portal: string): DeploymentEnvManifestV4 {
  if (!doc.deployments.some(d => samePortal(d.portal, portal))) {
    throw new Error(`no entry for portal ${portal}`);
  }
  return { ...doc, deployments: doc.deployments.filter(d => !samePortal(d.portal, portal)) };
}

export function patchEndpoints(
  doc: DeploymentEnvManifestV4,
  urls: { resolverGatewayUrl: string; accountServiceUrl: string },
  now: string,
): DeploymentEnvManifestV4 {
  return { ...doc, deployments: doc.deployments.map(d => ({ ...upgradeEntry(d), ...urls, updatedAt: now })) };
}

export function backfillDeployments(
  doc: DeploymentEnvManifestV4,
  v3: DeploymentEnvManifest,
  labels: readonly string[],
  opts: { now: string },
): DeploymentEnvManifestV4 {
  const { handles, protocols } = envHandlesFromShared(v3.shared as PublishedSharedConfig);
  const candidates = new Map<string, Deployment>();
  const portalsByLabel = new Map<string, Set<string>>();
  for (const label of labels) {
    const record = v3.versions[label];
    if (!record) {
      const available = Object.keys(v3.versions).sort().join(', ') || '(none)';
      throw new Error(`versions.${label} does not exist in the v3 document (available: ${available})`);
    }
    for (const entry of [record.current, ...record.history]) {
      const portal = entry.portal.toLowerCase();
      const { version, timestamp, ...fields } = entry;
      const seen = candidates.get(portal);
      if (seen) {
        if (timestamp < seen.deployedAt) {
          candidates.set(portal, { ...seen, deployedAt: timestamp });
        }
        continue;
      }
      const owned = portalsByLabel.get(version) ?? new Set<string>();
      owned.add(portal);
      portalsByLabel.set(version, owned);
      if (owned.size > 1) {
        throw new Error(`label ${version} names two portals: ${[...owned].join(', ')}`);
      }
      candidates.set(portal, {
        ...fields,
        ...handles,
        schemaVersion: ENTRY_SCHEMA_VERSION,
        label: version,
        deployedAt: timestamp,
        updatedAt: opts.now,
        protocols,
      } as Deployment);
    }
  }
  const present = new Set(doc.deployments.map(d => d.portal.toLowerCase()));
  const added = [...candidates.values()].filter(d => !present.has(d.portal.toLowerCase()));
  for (const entry of added) {
    validateDeployment(entry);
  }
  return added.length === 0 ? doc : { ...doc, deployments: [...doc.deployments, ...added] };
}

export function diffManifests(before: DeploymentEnvManifestV4, after: DeploymentEnvManifestV4): string[] {
  const lines: string[] = [];
  for (const old of before.deployments) {
    const next = after.deployments.find(d => samePortal(d.portal, old.portal));
    if (!next) {
      lines.push(`removed ${old.label} ${old.portal}`);
      continue;
    }
    const keys = [...new Set([...Object.keys(old), ...Object.keys(next)])].filter(
      k => JSON.stringify(old[k as keyof Deployment]) !== JSON.stringify(next[k as keyof Deployment]),
    );
    if (keys.length > 0) {
      lines.push(`replaced ${next.label} ${next.portal} (${keys.join(', ')})`);
    }
  }
  for (const next of after.deployments) {
    if (!before.deployments.some(d => samePortal(d.portal, next.portal))) {
      lines.push(`added ${next.label} ${next.portal}`);
    }
  }
  return lines;
}

export function v4KeyFor(key: string): string {
  if (!key.endsWith('.json')) {
    throw new Error(`manifest key ${key} does not end in .json`);
  }
  return key.replace(/\.json$/, '.v4.json');
}

export interface PublishClients {
  s3: S3Client;
  cloudfront: CloudFrontClient;
}

export function defaultClients(): PublishClients {
  const credentials = cliCredentialProvider();
  return {
    s3: new S3Client({ region: 'us-east-1', credentials }),
    cloudfront: new CloudFrontClient({ region: 'us-east-1', credentials }),
  };
}

export async function readObjectJson<T>(s3: S3Client, bucket: string, key: string): Promise<T | undefined> {
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return JSON.parse(await res.Body!.transformToString('utf8')) as T;
  } catch (err: unknown) {
    if (err instanceof NoSuchKey) {
      return undefined;
    }
    throw err;
  }
}

export async function publishDeploymentEnvManifestV4(opts: {
  bucket: string;
  distributionId: string;
  key: string;
  label?: string;
  plan?: boolean;
  clients?: PublishClients;
  mutate: (doc: DeploymentEnvManifestV4) => DeploymentEnvManifestV4;
}): Promise<{ before: DeploymentEnvManifestV4; after: DeploymentEnvManifestV4; changes: string[] }> {
  const { s3, cloudfront } = opts.clients ?? defaultClients();
  console.log(`Fetching s3://${opts.bucket}/${opts.key}...`);
  const fetched = await readObjectJson<Partial<DeploymentEnvManifestV4> | null>(s3, opts.bucket, opts.key);
  if (fetched !== undefined && fetched?.schemaVersion !== '4') {
    throw new Error(
      `s3://${opts.bucket}/${opts.key} holds schemaVersion ${JSON.stringify(fetched?.schemaVersion)}, not "4"; refusing to overwrite it.`,
    );
  }
  const before = (fetched as DeploymentEnvManifestV4 | undefined) ?? emptyManifestV4();
  const after = opts.mutate(before);
  validateManifestV4(after);
  const changes = diffManifests(before, after);
  console.log(changes.length ? changes.map(l => `  ${l}`).join('\n') : '  (no entry changes)');
  if (opts.plan) {
    console.log(`--plan: no write to s3://${opts.bucket}/${opts.key}.`);
    return { before, after, changes };
  }
  const body = JSON.stringify(after, null, 2) + '\n';
  if (fetched !== undefined && body === JSON.stringify(before, null, 2) + '\n') {
    console.log(`No change to s3://${opts.bucket}/${opts.key}; nothing written.`);
    return { before, after, changes };
  }
  console.log(`Uploading ${body.length} bytes to s3://${opts.bucket}/${opts.key}...`);
  await s3.send(
    new PutObjectCommand({
      Bucket: opts.bucket,
      Key: opts.key,
      Body: body,
      ContentType: 'application/json',
      CacheControl: 'public, max-age=60',
    }),
  );
  console.log(`Invalidating /${opts.key} on CloudFront distribution ${opts.distributionId}...`);
  await cloudfront.send(
    new CreateInvalidationCommand({
      DistributionId: opts.distributionId,
      InvalidationBatch: {
        CallerReference: `${opts.label ?? 'publish'}-v4-${Date.now()}`,
        Paths: { Quantity: 1, Items: [`/${opts.key}`] },
      },
    }),
  );
  return { before, after, changes };
}

export type { DeploymentEntry };
