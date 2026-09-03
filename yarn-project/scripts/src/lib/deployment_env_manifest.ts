import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import { type DeploymentEnvState, ccipGatewayUrl } from '@oxide/deploy-lib/deployment_env_state.js';
import type { VersionDeployment } from '@oxide/deploy-lib/state.js';

import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import { GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import AjvDefault, { type ValidateFunction } from 'ajv';
import addFormatsDefault from 'ajv-formats';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The schema-3 `<deployment-env>.json` document and its read-modify-write publisher. One CloudFront-fronted object
 * per env holds the `shared` (version-independent) block plus every version's current+history tuple. The one writer
 * is `05-manifest --legacy`, which mutates `versions` and preserves every other key; serialize publishes so a
 * read-modify-write race cannot drop one.
 */

// ajv + ajv-formats ship CommonJS default exports; unwrap defensively rather than flipping
// esModuleInterop for the whole workspace.
type AjvCtor = new (opts?: { allErrors?: boolean; strict?: boolean }) => {
  compile: (schema: unknown) => ValidateFunction;
};
const Ajv: AjvCtor = ((AjvDefault as { default?: unknown }).default ?? AjvDefault) as AjvCtor;
const addFormats: (ajv: unknown) => void = ((addFormatsDefault as { default?: unknown }).default ??
  addFormatsDefault) as (ajv: unknown) => void;

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/** Deployment-env-level, version-independent deployment. Zeros/empties until the deployment env deploy
 * populates them. */
export interface SharedConfig {
  chainId: string;
  /** Permanent name store and pointer root. */
  nameRegistry: string;
  /** Replaceable per-user metadata store the NameRegistry currently points at. */
  accountMetadataRegistry: string;
  paymaster: string;
  accountFactory: string;
  resolverProofVerifier: string;
  depositFeeStore: string;
  entryPoint: string;
  /** Permanent CREATE2 deployer every SIPA address commits to. */
  sipaFactory: string;
  /** Latest CCIP resolution module (`NameRegistry.resolver`). */
  sipaResolver: string;
  /** L1 -> L2 relay of registered names (`RegistrationController.NAME_PORTAL`). */
  namePortal: string;
  /** Linked library the resolver-proof verifier was deployed against (for source verification). */
  zkTranscriptLib: string;
  /** Shared L1 handles every version's portal binds to. */
  token: string;
  certManager: string;
  nitroValidator: string;
  ensDomain: string;
  ensNode: string;
  resolverGatewayUrl: string;
  accountServiceUrl: string;
}

/** The published per-version entry: on-chain tuple + the provenance the deploy can't read from chain. */
export type DeploymentEntry = VersionDeployment & {
  version: string;
  gitSha: string;
  timestamp: string;
  frozenNotesRefundVkSha256: string;
  frozenDepositRefundVkSha256: string;
  unprocessedDepositRefundVkSha256: string;
};

export interface VersionRecord {
  current: DeploymentEntry;
  history: DeploymentEntry[];
}

export interface DeploymentEnvManifest {
  schemaVersion: '3';
  shared: SharedConfig;
  versions: Record<string, VersionRecord>;
}

/** A fully-zeroed shared block — what a freshly-seeded or migrated doc carries; no step writes `shared`. */
export function zeroShared(): SharedConfig {
  return {
    chainId: '0',
    nameRegistry: ZERO_ADDRESS,
    accountMetadataRegistry: ZERO_ADDRESS,
    paymaster: ZERO_ADDRESS,
    accountFactory: ZERO_ADDRESS,
    resolverProofVerifier: ZERO_ADDRESS,
    depositFeeStore: ZERO_ADDRESS,
    entryPoint: ZERO_ADDRESS,
    sipaFactory: ZERO_ADDRESS,
    sipaResolver: ZERO_ADDRESS,
    namePortal: ZERO_ADDRESS,
    zkTranscriptLib: ZERO_ADDRESS,
    token: ZERO_ADDRESS,
    certManager: ZERO_ADDRESS,
    nitroValidator: ZERO_ADDRESS,
    ensDomain: '',
    ensNode: '',
    resolverGatewayUrl: '',
    accountServiceUrl: '',
  };
}

/**
 * Assemble the `shared` block from env SSM: deployment env contracts, shared L1 handles (chain id,
 * token, certManager, nitroValidator), and the ENS + service endpoints. The ZKTranscriptLib linked-lib address
 * falls back to the zero address on deployment envs deployed before it was captured; ENS/URL fields are empty
 * until provisioned.
 */
export async function readSharedConfig(state: DeploymentEnvState): Promise<SharedConfig> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error(
      'no deployment-env contracts recorded under /oxide/<env>/shared/{name-registry,account-metadata-registry,paymaster,account-factory,resolver-proof-verifier,deposit-fee-store,entry-point,sipa-factory,sipa-resolver} — run the deployment-env contracts step first (an env deployed before the registry split records account-registry only).',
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
    depositFeeStore: contracts.depositFeeStore,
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

const SCHEMA_RELATIVE_PATHS = ['../generated/deployment-env-manifest.schema.json'];

export function loadValidator(): ValidateFunction {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  // The schema lives at `src/generated/deployment-env-manifest.schema.json`, copied to `dest/generated/` by the
  // build. Resolving relative to this module works for both `dest/lib/*.js` and `dest/deploy/*.js`.
  const base = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of SCHEMA_RELATIVE_PATHS) {
    try {
      return ajv.compile(JSON.parse(readFileSync(path.resolve(base, rel), 'utf8')));
    } catch {
      // try next
    }
  }
  throw new Error(`deployment-env-manifest.schema.json not found relative to ${base}.`);
}

function formatErrors(validate: ValidateFunction): string {
  return (validate.errors ?? []).map(e => `  - ${e.instancePath} ${e.message}`).join('\n');
}

/** Validate one deployment entry in isolation — a failure here is easier to debug than in the full doc. */
export function validateDeploymentEntry(validate: ValidateFunction, entry: DeploymentEntry): void {
  const wrapped: DeploymentEnvManifest = {
    schemaVersion: '3',
    shared: zeroShared(),
    versions: { [entry.version]: { current: entry, history: [] } },
  };
  if (!validate(wrapped)) {
    throw new Error(`Input entry failed schema validation:\n${formatErrors(validate)}`);
  }
}

async function fetchManifest(s3: S3Client, bucket: string, key: string): Promise<DeploymentEnvManifest> {
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const parsed = JSON.parse(await res.Body!.transformToString('utf8')) as Partial<DeploymentEnvManifest>;
    // A conforming v3 object is reused verbatim (preserving the other writer's keys); anything else
    // (a hand-seeded placeholder, an older document) seeds fresh rather than crash.
    if (parsed && parsed.schemaVersion === '3' && parsed.versions) {
      return parsed as DeploymentEnvManifest;
    }
    console.log('  existing object is not a v3 manifest — seeding a fresh one.');
  } catch (err: unknown) {
    if (!(err instanceof NoSuchKey)) {
      throw err;
    }
    console.log('  no existing object — seeding a fresh manifest.');
  }
  return { schemaVersion: '3', shared: zeroShared(), versions: {} };
}

/**
 * Fetch `<deployment-env>.json`, apply `mutate`, validate the full payload, upload, and invalidate CloudFront.
 * Self-heals a legacy doc missing `shared` by seeding zeros, so the required-`shared` schema never
 * rejects a pre-existing object.
 */
export async function publishDeploymentEnvManifest(opts: {
  bucket: string;
  distributionId: string;
  key: string;
  region?: string;
  label?: string;
  mutate: (manifest: DeploymentEnvManifest) => void;
}): Promise<void> {
  const region = opts.region ?? 'us-east-1';
  const credentials = cliCredentialProvider();
  const s3 = new S3Client({ region, credentials });
  const cloudfront = new CloudFrontClient({ region: 'us-east-1', credentials });

  console.log(`Fetching s3://${opts.bucket}/${opts.key}...`);
  const manifest = await fetchManifest(s3, opts.bucket, opts.key);
  if (!manifest.shared) {
    manifest.shared = zeroShared();
  }
  opts.mutate(manifest);

  console.log('Validating full manifest payload against schema...');
  const validate = loadValidator();
  if (!validate(manifest)) {
    throw new Error(`Schema validation failed:\n${formatErrors(validate)}`);
  }

  const body = JSON.stringify(manifest, null, 2) + '\n';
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
        CallerReference: `${opts.label ?? 'publish'}-${Date.now()}`,
        Paths: { Quantity: 1, Items: [`/${opts.key}`] },
      },
    }),
  );
}
