import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import { type DeploymentEnvState, ccipGatewayUrl } from '@oxide/deploy-lib/deployment_env_state.js';

import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import { GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import AjvDefault, { type ValidateFunction } from 'ajv';
import addFormatsDefault from 'ajv-formats';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The `<deployment-env>.v4.json` document: `{ schemaVersion: "4", deployments: [Deployment…] }`, one self-contained
 * entry per portal. Entries are frozen facts: a republish can change provenance, the fleet fields, the endpoints and
 * the relayer identity, never a chain handle; a new deployment appends one entry and changes no other entry;
 * membership means supported. `05-manifest` is the only writer; publishes are read-modify-write with no
 * compare-and-swap, so one operator publishes at a time per env.
 */

type AjvCtor = new (opts?: { allErrors?: boolean; strict?: boolean }) => {
  compile: (schema: unknown) => ValidateFunction;
};
const Ajv: AjvCtor = ((AjvDefault as { default?: unknown }).default ?? AjvDefault) as AjvCtor;
const addFormats: (ajv: unknown) => void = ((addFormatsDefault as { default?: unknown }).default ??
  addFormatsDefault) as (ajv: unknown) => void;

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/** The env-level handles every entry carries, read from `/oxide/<env>/shared/*` at publish time. */
export interface SharedConfig {
  chainId: string;
  nameRegistry: string;
  accountMetadataRegistry: string;
  paymaster: string;
  accountFactory: string;
  resolverProofVerifier: string;
  entryPoint: string;
  /** Permanent CREATE2 deployer every SIPA address commits to, and the add-only register of blessed intent
   *  implementations each version's deploy adds its pair to. */
  sipaFactory: string;
  sipaRecoveryProtocol?: 'legacy-eoa' | 'account';
  environmentGeneration?: string;
  sipaResolver: string;
  namePortal: string;
  zkTranscriptLib: string;
  token: string;
  certManager: string;
  nitroValidator: string;
  ensDomain: string;
  ensNode: string;
  resolverGatewayUrl: string;
  accountServiceUrl: string;
}

export async function readSharedConfig(state: DeploymentEnvState): Promise<SharedConfig> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error(
      'no deployment-env contracts recorded under /oxide/<env>/shared/{name-registry,account-metadata-registry,paymaster,account-factory,resolver-proof-verifier,entry-point,sipa-factory,sipa-resolver} — run the deployment-env contracts step first (an env deployed before the registry split records account-registry only).',
    );
  }
  const [chainId, token, certManager, nitroValidator, ensDomain, ensNode, resolverBase, accountUrl] = await Promise.all(
    [
      state.chainId(),
      state.token(),
      state.certManager(),
      state.nitroValidator(),
      state.getEnsDomain(),
      state.getEnsNode(),
      state.getResolverServiceUrl(),
      state.accountServiceUrl(),
    ],
  );
  return {
    chainId,
    nameRegistry: contracts.nameRegistry,
    accountMetadataRegistry: contracts.accountMetadataRegistry,
    paymaster: contracts.paymaster,
    accountFactory: contracts.accountFactory,
    resolverProofVerifier: contracts.resolverProofVerifier,
    entryPoint: contracts.entryPoint,
    sipaFactory: contracts.sipaFactory,
    sipaResolver: contracts.sipaResolver,
    namePortal: contracts.namePortal ?? ZERO_ADDRESS,
    zkTranscriptLib: contracts.zkTranscriptLib ?? ZERO_ADDRESS,
    token,
    certManager,
    nitroValidator,
    ensDomain: ensDomain ?? '',
    ensNode: ensNode ?? '',
    resolverGatewayUrl: resolverBase ? ccipGatewayUrl(resolverBase) : '',
    accountServiceUrl: accountUrl ?? '',
  };
}

export type Deployment = SharedConfig & {
  withdrawalProtocol?: 'legacy' | 'l1-operation';
  portal: string;
  label: string;
  deployedAt: string;
  updatedAt: string;
  gitSha: string;
  rollupVersion: string;
  l2Token: string;
  l2Broadcaster: string;
  enclaveUrl: string;
  pcr0: string;
  frozenNotesRefundVerifier: string;
  frozenDepositRefundVerifier: string;
  unprocessedDepositRefundVerifier: string;
  frozenNotesRefundVkSha256: string;
  frozenDepositRefundVkSha256: string;
  unprocessedDepositRefundVkSha256: string;
  depositSubsidy: string;
  withdrawalSubsidy: string;
  proverSubsidy: string;
  plainWithdrawalExecutor: string;
  operationExecutor: string;
  fpcFunder: string;
  fpcBeneficiary: string;
  fpcBeneficiarySalt: string;
  firstProverProofSubmitter?: string;
  /** The rollup version's blessed intent implementations. Absent on entries published before the implementations
   *  became version-scoped. */
  depositSIPAImplementation?: string;
  registrationSIPAImplementation?: string;
  relayerAddress?: string;
  /** The EOA that registers this deployment's enclaves on L1. Monitors compare `TEEAdded` senders with it. */
  registrarAddress?: string;
  swapEscrowFactory?: string;
  registrationController?: string;
};

export interface DeploymentEnvManifest {
  schemaVersion: '4';
  deployments: Deployment[];
}

export function emptyManifest(): DeploymentEnvManifest {
  return { schemaVersion: '4', deployments: [] };
}

/** The fields a republish of a known portal may change. The writer owns `deployedAt` and `updatedAt`; every other
 *  field of the stored entry is frozen. `swapEscrowFactory` is a standalone contract that no other contract of the
 *  entry binds: the wallet records the factory on each withdrawal it opens, so a moved factory serves new withdrawals
 *  and leaves the open ones on the factory they were opened with. */
const MUTABLE_FIELDS: ReadonlySet<string> = new Set([
  'gitSha',
  'enclaveUrl',
  'pcr0',
  'resolverGatewayUrl',
  'accountServiceUrl',
  'relayerAddress',
  'registrarAddress',
  'firstProverProofSubmitter',
  'swapEscrowFactory',
]);

/** The fields the env provisions after the first publish: a stored zero address or empty string may take a real
 *  value once, and is frozen from then on. */
const LATE_FIELDS: ReadonlySet<string> = new Set(['namePortal', 'zkTranscriptLib', 'ensDomain', 'ensNode']);

/** The fields the writer no longer produces. A stored entry carries its value through a republish untouched — it is
 *  frozen, not mutable — and a new entry never gains one. `pool` and its successor `depositGateway` both named the
 *  contract deposits routed through before a SIPA settled straight into the Portal. `withdrawalSubsidyManager` paid
 *  the withdrawal, refund and prover subsidies before they split into `withdrawalSubsidy` and `proverSubsidy`.
 *  `l2SipaBroadcaster` named the L2 `Broadcaster` before its rename from `SIPABroadcaster`, and `depositSubsidyManager`
 *  named the `DepositSubsidy` before its rename from `DepositSubsidyManager`. */
const RETIRED_FIELDS: ReadonlySet<string> = new Set([
  'depositFeeStore',
  'pool',
  'depositGateway',
  'withdrawalSubsidyManager',
  'l2SipaBroadcaster',
  'depositSubsidyManager',
]);

function normalize(value: unknown): unknown {
  return typeof value === 'string' && value.startsWith('0x') ? value.toLowerCase() : value;
}

function isUnset(value: unknown): boolean {
  return value === '' || normalize(value) === ZERO_ADDRESS;
}

function samePortal(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

const SCHEMA_PATH = '../generated/deployment-env-manifest.schema.json';

interface SchemaDocument {
  properties: { deployments: { items: unknown } };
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

export function loadValidator(): ValidateFunction {
  return newAjv().compile(loadSchema());
}

let entryValidator: ValidateFunction | undefined;

export function validateDeployment(entry: unknown): asserts entry is Deployment {
  entryValidator ??= newAjv().compile(loadSchema().properties.deployments.items);
  if (!entryValidator(entry)) {
    const portal = (entry as { portal?: string })?.portal ?? '?';
    throw new Error(`entry ${portal} fails the deployment schema:\n${formatErrors(entryValidator)}`);
  }
}

export function validateManifest(doc: DeploymentEnvManifest): void {
  const validate = loadValidator();
  if (!validate(doc)) {
    throw new Error(`manifest fails schema validation:\n${formatErrors(validate)}`);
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

export function upsertDeployment(doc: DeploymentEnvManifest, entry: Deployment, now: string): DeploymentEnvManifest {
  const index = doc.deployments.findIndex(d => samePortal(d.portal, entry.portal));
  if (index === -1) {
    const clash = doc.deployments.find(d => d.label === entry.label);
    if (clash) {
      throw new Error(`label ${entry.label} already names portal ${clash.portal}; a new portal needs a new label`);
    }
    return { ...doc, deployments: [...doc.deployments, { ...entry, deployedAt: now, updatedAt: now }] };
  }
  const stored = doc.deployments[index];
  const retired: Record<string, unknown> = {};
  for (const key of Object.keys(stored) as (keyof Deployment)[]) {
    if (key === 'deployedAt' || key === 'updatedAt' || MUTABLE_FIELDS.has(key)) {
      continue;
    }
    if (RETIRED_FIELDS.has(key)) {
      retired[key] = stored[key];
      continue;
    }
    if (LATE_FIELDS.has(key) && isUnset(stored[key])) {
      continue;
    }
    if (normalize(stored[key]) !== normalize(entry[key])) {
      throw new Error(`${key} changed for portal ${stored.portal}; deploy under a new label`);
    }
  }
  const replaced = { ...entry, ...retired, deployedAt: stored.deployedAt, updatedAt: now };
  return { ...doc, deployments: doc.deployments.map((d, i) => (i === index ? replaced : d)) };
}

export function removeDeployment(doc: DeploymentEnvManifest, portal: string): DeploymentEnvManifest {
  if (!doc.deployments.some(d => samePortal(d.portal, portal))) {
    throw new Error(`no entry for portal ${portal}`);
  }
  return { ...doc, deployments: doc.deployments.filter(d => !samePortal(d.portal, portal)) };
}

export function patchEndpoints(
  doc: DeploymentEnvManifest,
  urls: { resolverGatewayUrl: string; accountServiceUrl: string },
  now: string,
): DeploymentEnvManifest {
  return { ...doc, deployments: doc.deployments.map(d => ({ ...d, ...urls, updatedAt: now })) };
}

export function diffManifests(before: DeploymentEnvManifest, after: DeploymentEnvManifest): string[] {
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

async function readManifestObject(
  s3: S3Client,
  bucket: string,
  key: string,
): Promise<{ document: Partial<DeploymentEnvManifest> | null; etag: string } | undefined> {
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if (!res.ETag) {
      throw new Error(`s3://${bucket}/${key} came back without an ETag; a conditional write is not possible.`);
    }
    return { document: JSON.parse(await res.Body!.transformToString('utf8')), etag: res.ETag };
  } catch (err: unknown) {
    if (err instanceof NoSuchKey) {
      return undefined;
    }
    throw err;
  }
}

/** The stored document, or undefined while the object does not exist. A document of another schema is refused. */
export async function readStoredManifest(
  s3: S3Client,
  bucket: string,
  key: string,
): Promise<DeploymentEnvManifest | undefined> {
  const read = await readManifestObject(s3, bucket, key);
  if (read === undefined) {
    return undefined;
  }
  requireSchemaV4(read.document, bucket, key);
  validateManifest(read.document);
  return read.document;
}

function requireSchemaV4(
  document: Partial<DeploymentEnvManifest> | null,
  bucket: string,
  key: string,
): asserts document is DeploymentEnvManifest {
  if (document?.schemaVersion !== '4') {
    throw new Error(
      `s3://${bucket}/${key} holds schemaVersion ${JSON.stringify(document?.schemaVersion)}, not "4"; refusing to overwrite it.`,
    );
  }
}

export async function publishDeploymentEnvManifest(opts: {
  bucket: string;
  distributionId: string;
  kmsKeyArn: string;
  key: string;
  label?: string;
  plan?: boolean;
  clients?: PublishClients;
  mutate: (doc: DeploymentEnvManifest) => DeploymentEnvManifest;
}): Promise<{ before: DeploymentEnvManifest; after: DeploymentEnvManifest; changes: string[] }> {
  const { s3, cloudfront } = opts.clients ?? defaultClients();
  console.log(`Fetching s3://${opts.bucket}/${opts.key}...`);
  const read = await readManifestObject(s3, opts.bucket, opts.key);
  if (read !== undefined) {
    requireSchemaV4(read.document, opts.bucket, opts.key);
  }
  const before = (read?.document as DeploymentEnvManifest | undefined) ?? emptyManifest();
  const after = opts.mutate(before);
  validateManifest(after);
  const changes = diffManifests(before, after);
  console.log(changes.length ? changes.map(l => `  ${l}`).join('\n') : '  (no entry changes)');
  if (opts.plan) {
    console.log(`--plan: no write to s3://${opts.bucket}/${opts.key}.`);
    return { before, after, changes };
  }
  const body = JSON.stringify(after, null, 2) + '\n';
  if (read !== undefined && body === JSON.stringify(before, null, 2) + '\n') {
    console.log(`No change to s3://${opts.bucket}/${opts.key}; nothing written.`);
    return { before, after, changes };
  }
  console.log(`Uploading ${body.length} bytes to s3://${opts.bucket}/${opts.key}...`);
  const condition = read === undefined ? { IfNoneMatch: '*' } : { IfMatch: read.etag };
  try {
    await s3.send(
      new PutObjectCommand({
        Bucket: opts.bucket,
        Key: opts.key,
        Body: body,
        ContentType: 'application/json',
        CacheControl: 'public, max-age=60',
        ServerSideEncryption: 'aws:kms',
        SSEKMSKeyId: opts.kmsKeyArn,
        ...condition,
      }),
    );
  } catch (err: unknown) {
    if ((err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode === 412) {
      throw new Error(`s3://${opts.bucket}/${opts.key} changed since it was read; re-run the publish.`);
    }
    throw err;
  }
  console.log(`Invalidating /${opts.key} on CloudFront distribution ${opts.distributionId}...`);
  await cloudfront.send(
    new CreateInvalidationCommand({
      DistributionId: opts.distributionId,
      InvalidationBatch: {
        CallerReference: `${opts.label ?? 'publish'}-${Date.now()}`,
        Paths: { Quantity: 1, Items: [`/${opts.key}`] },
      },
    }),
  );
  return { before, after, changes };
}
