import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { cleanCommit, hex40, hex64, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';
import { deployEnvironment, environmentChain, environmentName, requireL1Chain } from '../lib/environment.js';
import { bucketPattern } from '../lib/release_schema.js';
import {
  type CatalogRef,
  catalogPath,
  fetchCatalogBytes,
  fetchCatalogJson,
  parseCatalogRef,
} from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';
import {
  type Store,
  type UnitRecord,
  type UnitSpec,
  parseRevisionRef,
  publishRevision,
  readCurrent,
  readRecord,
  s3Store,
} from '../lib/unit_record.js';
import { deploymentSeedBytes, parseSeed, parseSeedDocument, seedFile } from './parse_bridge_seed.js';

const address = /^0x[a-fA-F0-9]{40}$/;
const bytes32 = /^0x[a-fA-F0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]*)$/;

export type DeploymentProof = { blockNumber: string; transactionHash: string; blockHash: string; codeHash: string };

// A withdrawal executor an earlier revision used. Withdrawals burned on L2 name their executor, so the relayer keeps
// finalizing for it with the withdrawal subsidy that was bound to it.
export type RetiredExecutor = {
  plainWithdrawalExecutor: string;
  withdrawalSubsidy: string | null;
  revision: CatalogRef;
};

// A bridge's own fields: what one bridge run verifies, without the record envelope.
export type BridgeBody = {
  workspace: string;
  sourceCommit: string;
  seed: CatalogRef;
  l1ChainId: number;
  l1GenesisHash: string;
  rollupVersion: string;
  rollup: string;
  portal: string;
  token: string;
  proverSubsidy: string;
  withdrawalSubsidy: string | null;
  withdrawalPriceFeed: string | null;
  plainWithdrawalExecutor: string;
  firstProverProofSubmitter: string;
  fpcFunder: string;
  certManager: string;
  nitroValidator: string;
  frozenNotesRefundVerifier: string;
  frozenDepositRefundVerifier: string;
  unprocessedDepositRefundVerifier: string;
  frozenNotesRefundVkSha256: string;
  frozenDepositRefundVkSha256: string;
  unprocessedDepositRefundVkSha256: string;
  claimFpc: { beneficiary: string; classId: string; salt: string };
  portalDeployment: DeploymentProof;
  l2Artifact: CatalogRef & { classId: string };
  peripheryDeployment: {
    plainWithdrawalExecutor: DeploymentProof;
    firstProverProofSubmitter: DeploymentProof;
    proverSubsidy: DeploymentProof;
    withdrawalSubsidy: DeploymentProof | null;
  };
};

// The facts file one bridge run writes (deploy_bridge_contracts.sh): the body, its bridge ID and environment.
export type BridgeFacts = BridgeBody & { stage: 'verified'; environment: string; bridgeId: string };

export type BridgeReceipt = UnitRecord<BridgeBody & { retiredExecutors: RetiredExecutor[] }>;

// A bridge's fixed values: its seed and chain, the Portal, everything constructed into it, and the token. Every
// revision of a bridge has the same values, so they hash to the same anchorSha256. The token artifact counts by its
// class ID: a rebuild can change the artifact's bytes without changing the token.
const fixedFields = [
  'seed',
  'l1ChainId',
  'l1GenesisHash',
  'rollupVersion',
  'rollup',
  'portal',
  'token',
  'fpcFunder',
  'certManager',
  'nitroValidator',
  'frozenNotesRefundVerifier',
  'frozenDepositRefundVerifier',
  'unprocessedDepositRefundVerifier',
  'frozenNotesRefundVkSha256',
  'frozenDepositRefundVkSha256',
  'unprocessedDepositRefundVkSha256',
  'claimFpc',
  'portalDeployment',
] as const satisfies readonly (keyof BridgeBody)[];

// The contracts that only point at the Portal. A new revision may redeploy them.
const peripheryFields = [
  'plainWithdrawalExecutor',
  'firstProverProofSubmitter',
  'proverSubsidy',
  'withdrawalSubsidy',
  'withdrawalPriceFeed',
  'peripheryDeployment',
] as const satisfies readonly (keyof BridgeBody)[];

const pick = (body: BridgeBody, fields: readonly (keyof BridgeBody)[]) =>
  Object.fromEntries(fields.map(field => [field, body[field]]));

function deploymentProof(value: unknown, name: string): DeploymentProof {
  const proof = record(value, name);
  return {
    blockNumber: stringField(proof.blockNumber, `${name}.blockNumber`, /^[1-9][0-9]*$/),
    transactionHash: stringField(proof.transactionHash, `${name}.transactionHash`, bytes32),
    blockHash: stringField(proof.blockHash, `${name}.blockHash`, bytes32),
    codeHash: stringField(proof.codeHash, `${name}.codeHash`, bytes32),
  };
}

// The body fields of a bridge `id` in `environment`.
function parseBridgeBody(value: unknown, environment: string, bridgeId: string): BridgeBody {
  const r = record(value, 'bridge receipt');
  const portal = stringField(r.portal, 'portal', address);
  const token = stringField(r.token, 'token', bytes32);
  const withdrawalSubsidy =
    r.withdrawalSubsidy === null ? null : stringField(r.withdrawalSubsidy, 'withdrawalSubsidy', address);
  const withdrawalPriceFeed =
    r.withdrawalPriceFeed === null ? null : stringField(r.withdrawalPriceFeed, 'withdrawalPriceFeed', address);
  requireValue((withdrawalSubsidy === null) === (withdrawalPriceFeed === null), 'withdrawal fields must be paired');
  const claim = record(r.claimFpc, 'claimFpc');
  const l2 = record(r.l2Deployment, 'l2Deployment');
  requireValue(
    stringField(l2.address, 'l2Deployment.address', bytes32).toLowerCase() === token.toLowerCase(),
    'L2 deployment address differs from token',
  );
  requireValue(
    stringField(l2.portal, 'l2Deployment.portal', address).toLowerCase() === portal.toLowerCase(),
    'L2 deployment Portal differs from bridge Portal',
  );
  requireValue(l2.verifiedAt === 'checkpointed', 'L2 token has not reached the checkpointed gate');
  const artifact = record(r.l2Artifact, 'l2Artifact');
  const artifactRef = parseCatalogRef(artifact, environment, 'artifacts/contracts/l2-token/');
  requireValue(
    artifactRef.path === catalogPath(environment, `artifacts/contracts/l2-token/${artifactRef.sha256}/OxideToken.json`),
    'invalid L2 artifact path',
  );
  const classId = stringField(artifact.classId, 'l2Artifact.classId', bytes32);
  requireValue(
    classId.toLowerCase() === stringField(l2.classId, 'l2Deployment.classId', bytes32).toLowerCase(),
    'L2 artifact class ID differs from deployed token',
  );
  const initialization = record(r.initialization, 'initialization');
  requireValue(
    initialization.action === 'initialized' || initialization.action === 'reused',
    'Portal initialization was not verified',
  );
  requireValue(Number.isSafeInteger(r.l1ChainId) && (r.l1ChainId as number) > 0, 'invalid L1 chain ID');
  const seed = parseCatalogRef(r.seed, environment, `deployments/seeds/bridges/${bridgeId}/`);
  requireValue(
    seed.path === catalogPath(environment, `deployments/seeds/bridges/${bridgeId}/${seed.sha256}.json`),
    'invalid seed catalog path',
  );
  const periphery = record(r.peripheryDeployment, 'peripheryDeployment');
  requireValue(
    (periphery.withdrawalSubsidy === null) === (withdrawalSubsidy === null),
    'withdrawal subsidy deployment proof differs from withdrawalSubsidy',
  );
  const workspace = stringField(r.workspace, 'workspace', /^[a-z0-9_-]+$/);
  requireValue(workspace === `${environment}__${bridgeId}`, 'bridge workspace differs from bridge identity');
  return {
    workspace,
    sourceCommit: stringField(r.sourceCommit, 'sourceCommit', hex40),
    seed,
    l1ChainId: r.l1ChainId as number,
    l1GenesisHash: stringField(r.l1GenesisHash, 'l1GenesisHash', bytes32),
    rollupVersion: stringField(r.rollupVersion, 'rollupVersion', decimal),
    rollup: stringField(r.rollup, 'rollup', address),
    portal,
    token,
    proverSubsidy: stringField(r.proverSubsidy, 'proverSubsidy', address),
    withdrawalSubsidy,
    withdrawalPriceFeed,
    plainWithdrawalExecutor: stringField(r.plainWithdrawalExecutor, 'plainWithdrawalExecutor', address),
    firstProverProofSubmitter: stringField(r.firstProverProofSubmitter, 'firstProverProofSubmitter', address),
    fpcFunder: stringField(r.fpcFunder, 'fpcFunder', address),
    certManager: stringField(r.certManager, 'certManager', address),
    nitroValidator: stringField(r.nitroValidator, 'nitroValidator', address),
    frozenNotesRefundVerifier: stringField(r.frozenNotesRefundVerifier, 'frozenNotesRefundVerifier', address),
    frozenDepositRefundVerifier: stringField(r.frozenDepositRefundVerifier, 'frozenDepositRefundVerifier', address),
    unprocessedDepositRefundVerifier: stringField(
      r.unprocessedDepositRefundVerifier,
      'unprocessedDepositRefundVerifier',
      address,
    ),
    frozenNotesRefundVkSha256: stringField(r.frozenNotesRefundVkSha256, 'frozenNotesRefundVkSha256', hex64),
    frozenDepositRefundVkSha256: stringField(r.frozenDepositRefundVkSha256, 'frozenDepositRefundVkSha256', hex64),
    unprocessedDepositRefundVkSha256: stringField(
      r.unprocessedDepositRefundVkSha256,
      'unprocessedDepositRefundVkSha256',
      hex64,
    ),
    claimFpc: {
      beneficiary: stringField(claim.beneficiary, 'claimFpc.beneficiary', bytes32),
      classId: stringField(claim.classId, 'claimFpc.classId', bytes32),
      salt: stringField(claim.salt, 'claimFpc.salt', bytes32),
    },
    portalDeployment: deploymentProof(r.portalDeployment, 'portalDeployment'),
    l2Artifact: { ...artifactRef, classId },
    peripheryDeployment: {
      plainWithdrawalExecutor: deploymentProof(
        periphery.plainWithdrawalExecutor,
        'peripheryDeployment.plainWithdrawalExecutor',
      ),
      firstProverProofSubmitter: deploymentProof(
        periphery.firstProverProofSubmitter,
        'peripheryDeployment.firstProverProofSubmitter',
      ),
      proverSubsidy: deploymentProof(periphery.proverSubsidy, 'peripheryDeployment.proverSubsidy'),
      withdrawalSubsidy:
        periphery.withdrawalSubsidy === null
          ? null
          : deploymentProof(periphery.withdrawalSubsidy, 'peripheryDeployment.withdrawalSubsidy'),
    },
  };
}

export function parseBridgeFacts(value: unknown): BridgeFacts {
  const r = record(value, 'bridge receipt');
  requireValue(r.stage === 'verified', 'not a bridge receipt');
  const environment = stringField(r.environment, 'environment', environmentName);
  const bridgeId = parseUnitId('bridge', r.bridgeId, 'bridgeId');
  return { ...parseBridgeBody(r, environment, bridgeId), stage: 'verified', environment, bridgeId };
}

export const bridgeUnit: UnitSpec<BridgeBody & { retiredExecutors: RetiredExecutor[] }> = {
  kind: 'bridge',
  stages: ['verified'],
  anchoredBy: [],
  fixed: body => ({ ...pick(body, fixedFields), l2Artifact: body.l2Artifact.classId }),
  facts: body => pick(body, peripheryFields),
  parseBody: (r, { id, environment, previous }) => {
    requireL1Chain(environmentChain(environment), r, 'bridge receipt was deployed on another chain than its environment');
    const body = parseBridgeBody(r, environment, id);
    requireValue(Array.isArray(r.retiredExecutors), 'retiredExecutors must be a list');
    const retiredExecutors = r.retiredExecutors.map((value, index) => {
      const retired = record(value, `retiredExecutors[${index}]`);
      const revision = parseRevisionRef(retired.revision, environment, 'bridge', `retiredExecutors[${index}].revision`);
      requireValue(revision.id === id, `retiredExecutors[${index}] names another bridge`);
      return {
        plainWithdrawalExecutor: stringField(
          retired.plainWithdrawalExecutor,
          `retiredExecutors[${index}].plainWithdrawalExecutor`,
          address,
        ),
        withdrawalSubsidy:
          retired.withdrawalSubsidy === null
            ? null
            : stringField(retired.withdrawalSubsidy, `retiredExecutors[${index}].withdrawalSubsidy`, address),
        revision: revision.ref,
      };
    });
    requireValue(previous !== null || retiredExecutors.length === 0, 'a first bridge revision retires no executor');
    requireValue(
      retiredExecutors.every(
        retired => retired.plainWithdrawalExecutor.toLowerCase() !== body.plainWithdrawalExecutor.toLowerCase(),
      ),
      'the current withdrawal executor is listed as retired',
    );
    return { ...body, retiredExecutors };
  },
};

export function readBridge(store: Store, ref: unknown): BridgeReceipt {
  return readRecord(store, bridgeUnit, ref);
}

function requireIgnoredOutput(file: string): string {
  const resolved = path.resolve(file);
  requireValue(resolved.startsWith(`${root}${path.sep}`), 'bridge receipt output must be inside the repository');
  const ignored = run('git', ['check-ignore', '-q', '--', resolved], { allowFailure: true });
  requireValue(ignored.status === 0, 'bridge receipt output must be in a gitignored directory');
  return resolved;
}

// Publishes the bridge's first bridge revision, or a new one when only the periphery changed. A rerun that verifies
// the current facts again publishes nothing and prints the current reference.
export async function publishBridgeReceipt(args: string[]): Promise<void> {
  const [file, bucket, ...extra] = args;
  requireValue(file && bucket && extra.length === 0, 'usage: publish_bridge_receipt BRIDGE_JSON RELEASES_BUCKET');
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  const env = deployEnvironment();
  const environment = env.name;
  const sourceCommit = cleanCommit();
  const raw = record(parseJson(readFileSync(requireIgnoredOutput(file)), 'bridge receipt'), 'bridge receipt');
  const facts = parseBridgeFacts(raw);
  requireValue(facts.environment === environment, 'bridge receipt environment differs from TARGET_ENVIRONMENT');
  requireValue(facts.sourceCommit === sourceCommit, 'bridge receipt source commit differs from clean HEAD');
  const remoteSeed = fetchCatalogBytes(bucket, facts.seed);
  const checkedIn = parseSeedDocument(parseJson(readFileSync(seedFile(environment, facts.bridgeId)), 'bridge seed'));
  requireValue(
    remoteSeed.equals(deploymentSeedBytes(checkedIn)),
    'remote deployment seed differs from checked-in deployment',
  );
  const seed = parseSeed(parseJson(remoteSeed, 'bridge seed'));
  requireL1Chain(env.chain, raw, 'bridge receipt chain differs from the environment chain');
  requireValue(raw.rollupVersion === seed.rollupVersion, 'bridge receipt rollup version differs from its seed');
  // The facts file's other fields, such as the token and Portal initialization evidence, pass through. The record
  // envelope takes the stage, environment and bridge ID.
  const { stage: _stage, environment: _environment, bridgeId: _bridgeId, ...evidence } = raw;
  const { stage: _kind, environment: _scope, bridgeId, ...body } = facts;
  const { ref } = publishRevision(
    s3Store(bucket, environment),
    bridgeUnit,
    bridgeId,
    { ...evidence, ...body, stage: 'verified', requires: {}, retiredExecutors: [] },
    {
      // A later revision keeps the first run's fixed values and token evidence, and takes only the new periphery.
      carry: (current, next) => {
        const stored = current.record;
        const executor = (value: { plainWithdrawalExecutor: string }) => value.plainWithdrawalExecutor.toLowerCase();
        const retired =
          executor(next) === executor(stored)
            ? []
            : [
                {
                  plainWithdrawalExecutor: stored.plainWithdrawalExecutor,
                  withdrawalSubsidy: stored.withdrawalSubsidy,
                  revision: current.ref,
                },
              ];
        return {
          ...stored,
          ...pick(next, peripheryFields),
          sourceCommit,
          stage: 'verified',
          requires: {},
          retiredExecutors: [...stored.retiredExecutors, ...retired].filter(item => executor(item) !== executor(next)),
        };
      },
    },
  );
  console.log(JSON.stringify(ref, null, 2));
}

// Writes the bridge's current revision as current-bridge-ref.json and current-bridge.json, or neither before its first.
export function writeBridgeCurrent(args: string[]): void {
  const [bucket, bridgeId, directory, ...extra] = args;
  requireValue(bucket && bridgeId && directory && extra.length === 0, 'usage: bridge_current BUCKET BRIDGE_ID OUT_DIR');
  const environment = deployEnvironment().name;
  parseUnitId('bridge', bridgeId);
  const refFile = requireIgnoredOutput(path.join(directory, 'current-bridge-ref.json'));
  const receiptFile = requireIgnoredOutput(path.join(directory, 'current-bridge.json'));
  rmSync(refFile, { force: true });
  rmSync(receiptFile, { force: true });
  const current = readCurrent(s3Store(bucket, environment), bridgeUnit, bridgeId);
  if (!current) {
    console.log(`${bridgeId} has no bridge revision yet`);
    return;
  }
  mkdirSync(path.dirname(refFile), { recursive: true });
  writeFileSync(refFile, `${JSON.stringify(current.ref, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(receiptFile, `${JSON.stringify(fetchCatalogJson(bucket, current.ref), null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify(current.ref, null, 2));
}

const portalResources = [
  'external:registry',
  'external:underlying',
  'contract:oxidePortal',
  'contract:frozenNotesRelations',
  'contract:frozenNotesVerifier',
  'contract:frozenDepositRelations',
  'contract:frozenDepositVerifier',
  'contract:unprocessedDepositRelations',
  'contract:unprocessedDepositVerifier',
];
// A seed can pin an existing CertManager and NitroValidator in place of the bridge's own.
const deployedTeeResources = ['contract:certManager', 'contract:nitroValidator'];
const pinnedTeeResources = ['external:teeCertManager', 'external:teeNitroValidator'];
const skyResources = [
  'external:skyDai',
  'external:skyUsds',
  'external:skySUsds',
  'external:skyDaiUsds',
  'external:skyDaiPortal',
  'external:skyFpcFunder',
];
const peripheryResources = [
  'contract:plainWithdrawalExecutor',
  'contract:firstProverProofSubmitter',
  'contract:proverSubsidy',
  'contract:withdrawalSubsidy',
  'external:withdrawalPriceFeed',
  'call:setProverSubsidy',
  'call:setWithdrawalPricing',
  'call:setFrozenNotesRefundPricing',
  'call:setFrozenDepositRefundPricing',
  'call:setUnprocessedDepositRefundPricing',
];

// Run between plan and apply once a bridge has a bridge revision: the Portal and everything constructed into it are
// reused, and only periphery contracts may deploy.
export function checkBridgePlan(args: string[]): void {
  const [planFile, portal, ...extra] = args;
  requireValue(planFile && portal && extra.length === 0, 'usage: check_bridge_plan PLAN_JSON CURRENT_PORTAL');
  stringField(portal, 'current Portal', address);
  const plan = record(parseJson(readFileSync(planFile), 'bridge plan'), 'bridge plan');
  requireValue(Array.isArray(plan.resources), 'bridge plan has no resources');
  const resources = new Map(
    plan.resources.map(value => {
      const resource = record(value, 'bridge plan resource');
      return [stringField(resource.id, 'bridge plan resource ID'), resource];
    }),
  );
  // Sky's seed-pinned externals replace the plain funder among this bridge's fixed resources.
  const sky = skyResources.some(id => resources.has(id));
  const pinnedTee = pinnedTeeResources.some(id => resources.has(id));
  const fixedResources = [
    ...portalResources,
    ...(pinnedTee ? pinnedTeeResources : deployedTeeResources),
    ...(sky ? skyResources : ['contract:fpcFunder']),
  ];
  for (const [id, resource] of resources) {
    if (fixedResources.includes(id)) {
      requireValue(
        resource.action === 'reuse',
        `${id} would ${String(resource.action)}; the Portal and its ` +
          'constructor inputs are fixed for this bridge, so changing them needs a new bridge ID',
      );
    } else {
      requireValue(peripheryResources.includes(id), `unknown bridge resource ${id}`);
      requireValue(
        resource.action === 'reuse' ||
          resource.action === 'deploy' ||
          (id.startsWith('call:') && resource.action === 'call'),
        `${id} would ${String(resource.action)}`,
      );
    }
  }
  for (const id of fixedResources) requireValue(resources.has(id), `bridge plan has no ${id}`);
  requireValue(
    String(resources.get('contract:oxidePortal')!.address).toLowerCase() === portal.toLowerCase(),
    'bridge plan reuses another Portal than the current bridge revision',
  );
  const deploying = [...resources].filter(([, resource]) => resource.action === 'deploy').map(([id]) => id);
  console.log(`Bridge plan keeps ${portal}; deploying ${deploying.join(', ') || 'nothing'}`);
}

export async function fetchBridgeReceipt(args: string[]): Promise<void> {
  const [referenceFile, outputFile, expectedBucket, ...extra] = args;
  requireValue(
    referenceFile && outputFile && expectedBucket && extra.length === 0,
    'usage: fetch_bridge_receipt REF_JSON OUTPUT_JSON RELEASES_BUCKET',
  );
  const environment = deployEnvironment().name;
  const { ref } = parseRevisionRef(
    parseJson(readFileSync(referenceFile), 'bridge receipt reference'),
    environment,
    'bridge',
  );
  readBridge(s3Store(expectedBucket, environment), ref);
  const bytes = fetchCatalogBytes(expectedBucket, ref);
  const destination = requireIgnoredOutput(outputFile);
  mkdirSync(path.dirname(destination), { recursive: true });
  writeFileSync(destination, bytes, { flag: 'wx', mode: 0o600 });
}
