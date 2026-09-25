import { ccipGatewayUrl } from '@oxide/deploy-lib/deployment_env_state.js';
import { OxidePortalBytecode } from '@oxide/l1-contracts/artifacts.js';
import { TX_AMOUNT_CAP } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { type Hex, namehash } from 'viem';

import {
  type Deployment,
  type DeploymentEnvManifest,
  ZERO_ADDRESS,
  emptyManifest,
  upsertDeployment,
  validateManifest,
} from '../../lib/deployment_env_manifest.js';
import { type PredictedTuple, create2Address } from '../steps/l1_tuple.js';
import { REPO_ROOT, type addArtifactResources } from './artifacts.js';
import type { addVersionCloud } from './cloud_resources.js';
import type { DesiredContext } from './context.js';
import { type SavedPlan, digest, json } from './plan.js';
import type { ResolvedLabel } from './resolve.js';
import type { Resources } from './resources.js';

export async function readManifest(
  context: DesiredContext,
): Promise<{ doc: DeploymentEnvManifest; etag: string | null }> {
  const s3 = new S3Client({ region: context.spec.aws.region, credentials: context.credentials });
  try {
    const response = await s3.send(
      new GetObjectCommand({ Bucket: context.spec.manifest.bucket, Key: context.spec.manifest.key }),
    );
    if (!response.Body || !response.ETag) {
      throw new Error('The manifest object has no body or entity tag.');
    }
    const doc = JSON.parse(await response.Body.transformToString()) as DeploymentEnvManifest;
    validateManifest(doc);
    return { doc, etag: response.ETag };
  } catch (error) {
    if (error instanceof Error && error.name === 'NoSuchKey') {
      return { doc: emptyManifest(), etag: null };
    }
    throw error;
  } finally {
    s3.destroy();
  }
}

/** Whether `bytecode` contains the PUSH instruction that puts `value` on the EVM stack. */
export function bytecodePushes(bytecode: string, value: bigint): boolean {
  const hex = value.toString(16);
  const bytes = Math.ceil(hex.length / 2);
  if (value <= 0n || bytes > 32) {
    return false;
  }
  return bytecode.toLowerCase().includes(`${(0x5f + bytes).toString(16)}${hex.padStart(bytes * 2, '0')}`);
}

/**
 * The per-transaction amount cap of the predicted portal, in raw token units, when this build can prove it. The proof
 * is the CREATE2 address: the portal is the address of creation code that starts with this build's OxidePortal
 * bytecode. The value is `TX_AMOUNT_CAP` from the generated TypeScript constants, so the bytecode must also contain it:
 * a partial rebuild can leave the two out of step, and a frozen wrong value is worse than no value. A portal taken
 * from `existing` has no such proof, so the result is undefined. `compiled` defaults to this build's values.
 */
export function provenTxAmountCap(
  predicted: PredictedTuple,
  compiled: { portalBytecode: string; txAmountCap: bigint } = {
    portalBytecode: OxidePortalBytecode,
    txAmountCap: TX_AMOUNT_CAP,
  },
): string | undefined {
  if (predicted.given.includes('portal')) {
    return undefined;
  }
  const salt: Hex | undefined = predicted.salts.portal;
  const initcode: Hex | undefined = predicted.initcodes.portal;
  if (
    !salt ||
    !initcode ||
    !initcode.toLowerCase().startsWith(compiled.portalBytecode.toLowerCase()) ||
    !bytecodePushes(compiled.portalBytecode, compiled.txAmountCap) ||
    create2Address(salt, initcode).toLowerCase() !== predicted.addresses.portal.toLowerCase()
  ) {
    return undefined;
  }
  return compiled.txAmountCap.toString();
}

export function assertLabelIdentities(doc: DeploymentEnvManifest, labels: Map<string, ResolvedLabel>): void {
  for (const [version, label] of labels) {
    const entry = doc.deployments.find(d => d.label === version);
    if (!entry) {
      continue;
    }
    const expected = {
      portal: label.predicted.addresses.portal,
      l2Token: label.l2.token.instance.address,
      l2Broadcaster: label.l2.broadcaster.instance.address,
      fpcBeneficiary: label.inputs.fpcBeneficiary,
      rollupVersion: label.config.rollupVersion,
    };
    for (const [key, value] of Object.entries(expected)) {
      if (String(entry[key as keyof Deployment]).toLowerCase() !== value.toLowerCase()) {
        throw new Error(
          `Label ${version} already publishes a different ${key}. Use a new label or retain its external snapshot.`,
        );
      }
    }
  }
}

export function addExternalLabels(resources: Resources, context: DesiredContext, sourceDirectory: string): void {
  for (const [label, config] of Object.entries(context.spec.labels)) {
    if (config.mode !== 'external') {
      continue;
    }
    const bytes = readFileSync(path.resolve(sourceDirectory, config.snapshot));
    if (createHash('sha256').update(bytes).digest('hex') !== config.snapshotSha256) {
      throw new Error(`External label ${label} snapshot checksum differs.`);
    }
    const entry = JSON.parse(bytes.toString()) as Deployment;
    validateManifest({ schemaVersion: '4', deployments: [entry] });
    if (entry.label !== label) {
      throw new Error(`External label ${label} snapshot names another label.`);
    }
    resources.add({
      declaration: {
        id: `external/labels/${label}`,
        kind: 'external',
        operation: 'read',
        dependencies: [],
        inputs: json(config),
      },
      observe: async () => {
        const stored = (await readManifest(context)).doc.deployments.find(d => d.label === label);
        return {
          state: json(stored ?? null),
          complete: stored !== undefined && digest(stored) === digest(entry),
          delta: { retain: label, portal: entry.portal },
        };
      },
    });
  }
}

export function addManifestResource(
  resources: Resources,
  context: DesiredContext,
  labels: Map<string, ResolvedLabel>,
  options: {
    artifacts: Awaited<ReturnType<typeof addArtifactResources>>;
    clouds: Map<string, Awaited<ReturnType<typeof addVersionCloud>>>;
    dependencies: string[];
    now: string;
    savedPlan?: SavedPlan;
  },
) {
  const { spec } = context;
  const gitSha = execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const vk = (name: string) =>
    createHash('sha256')
      .update(readFileSync(path.join(REPO_ROOT, `noir-projects/${name}/target/keys/vk`)))
      .digest('hex');
  const hashes = {
    frozenNotesRefundVkSha256: vk('frozen_notes_refund'),
    frozenDepositRefundVkSha256: vk('frozen_deposit_refund'),
    unprocessedDepositRefundVkSha256: vk('unprocessed_deposit_refund'),
  };
  const intended = async (before: DeploymentEnvManifest): Promise<DeploymentEnvManifest | undefined> => {
    let result = before;
    for (const [version, label] of labels) {
      const artifacts = await options.artifacts.versions.get(version)!.read();
      const cloud = await options.clouds.get(version)!.read();
      const enclaveUrl = cloud.outputs.enclave_url?.value;
      if (!artifacts.enclave || typeof enclaveUrl !== 'string') {
        return undefined;
      }
      const a = label.predicted.addresses;
      const txAmountCap = provenTxAmountCap(label.predicted);
      const entry: Deployment = {
        label: version,
        portal: a.portal,
        l2Token: label.l2.token.instance.address,
        l2Broadcaster: label.l2.broadcaster.instance.address,
        rollupVersion: label.config.rollupVersion,
        fpcFunder: a.fpcFunder,
        fpcBeneficiary: label.inputs.fpcBeneficiary,
        fpcBeneficiarySalt: label.config.claimFpc.salt,
        frozenNotesRefundVerifier: a.frozenNotes,
        frozenDepositRefundVerifier: a.frozenDeposit,
        unprocessedDepositRefundVerifier: a.unprocessedDeposit,
        ...hashes,
        operationExecutor: a.operationExecutor,
        firstProverProofSubmitter: a.firstProverProofSubmitter,
        depositSIPAImplementation: a.depositSIPAImplementation,
        registrationSIPAImplementation: a.registrationSIPAImplementation,
        updateMetadataSIPAImplementation: a.updateMetadataSIPAImplementation,
        depositSubsidy: a.depositSubsidy,
        withdrawalSubsidy: a.withdrawalSubsidy,
        proverSubsidy: a.proverSubsidy,
        plainWithdrawalExecutor: a.plainWithdrawalExecutor,
        withdrawalProtocol: 'l1-operation',
        ...(label.config.relayer ? { relayerAddress: label.config.relayer.signer.address } : {}),
        ...(label.config.swapEscrowFactory ? { swapEscrowFactory: label.config.swapEscrowFactory } : {}),
        ...(txAmountCap ? { txAmountCap } : {}),
        enclaveUrl,
        pcr0: artifacts.enclave.pcr0,
        chainId: spec.l1.chainId,
        token: spec.l1.token.address,
        certManager: spec.l1.certManager.address,
        nitroValidator: spec.l1.nitroValidator.address,
        nameRegistry: context.contracts.nameRegistry.address,
        accountMetadataRegistry: context.contracts.accountMetadataRegistry.address,
        accountFactory: context.contracts.accountFactory.address,
        namePortal: context.contracts.namePortal.address,
        resolverProofVerifier: context.contracts.resolverProofVerifier.address,
        registrationController: context.contracts.registrationController.address,
        sipaFactory: context.contracts.sipaFactory.address,
        sipaRecoveryProtocol: 'account',
        ...('mode' in spec.contracts ? { environmentGeneration: spec.contracts.generation } : {}),
        sipaResolver: context.contracts.sipaResolver.address,
        entryPoint: context.contracts.entryPoint.address,
        paymaster: context.contracts.paymaster?.address ?? ZERO_ADDRESS,
        zkTranscriptLib: context.contracts.zkTranscriptLib?.address ?? ZERO_ADDRESS,
        ensDomain: spec.manifest.ensDomain,
        ensNode: spec.manifest.ensDomain ? namehash(spec.manifest.ensDomain) : '',
        resolverGatewayUrl: ccipGatewayUrl(spec.manifest.resolverGatewayUrl),
        accountServiceUrl: spec.manifest.accountServiceUrl,
        gitSha,
        deployedAt: options.now,
        updatedAt: options.now,
      };
      const previous = result.deployments.find(d => d.portal.toLowerCase() === entry.portal.toLowerCase());
      const candidate = upsertDeployment(result, entry, options.now);
      const replacement = candidate.deployments.find(d => d.portal.toLowerCase() === entry.portal.toLowerCase())!;
      const contents = (d: Deployment) =>
        Object.fromEntries(Object.entries(d).filter(([key]) => !['deployedAt', 'updatedAt'].includes(key)));
      if (!previous || digest(contents(previous)) !== digest(contents(replacement))) {
        result = candidate;
      }
    }
    validateManifest(result);
    return result;
  };
  const id = 'environment/manifest';
  const savedDelta = options.savedPlan?.nodes.find(n => n.resource.id === id)?.baseline.delta;
  const savedTarget =
    savedDelta && typeof savedDelta === 'object' && !Array.isArray(savedDelta)
      ? (savedDelta.after as unknown as DeploymentEnvManifest | null)
      : undefined;
  const targetDocument = (before: DeploymentEnvManifest) =>
    options.savedPlan ? Promise.resolve(savedTarget ?? undefined) : intended(before);
  resources.add({
    declaration: {
      id,
      kind: 'manifest',
      phase: 'publish',
      operation: 'publish',
      dependencies: options.dependencies.sort(),
      inputs: json({ destination: spec.manifest, labels: [...labels.keys()], gitSha, verificationKeys: hashes }),
    },
    observe: async () => {
      const before = await readManifest(context);
      const after = await targetDocument(before.doc);
      return {
        state: json(before),
        applyGuard: after ? digest(after) : null,
        complete: after !== undefined && digest(after) === digest(before.doc),
        ...(!after ? { blocked: 'Apply infrastructure and approve the fleet before publishing the manifest.' } : {}),
        delta: json({ before: before.doc, after: after ?? null }),
      };
    },
    apply: async () => {
      const baseline = options.savedPlan?.nodes.find(n => n.resource.id === id)?.baseline;
      if (
        !baseline ||
        !baseline.delta ||
        typeof baseline.delta !== 'object' ||
        Array.isArray(baseline.delta) ||
        !baseline.delta.after
      ) {
        throw new Error('The saved plan has no reviewed manifest document.');
      }
      const before = baseline.state as unknown as Awaited<ReturnType<typeof readManifest>>;
      const after = baseline.delta.after as unknown as DeploymentEnvManifest;
      validateManifest(after);
      const s3 = new S3Client({ region: spec.aws.region, credentials: context.credentials });
      try {
        await s3.send(
          new PutObjectCommand({
            Bucket: spec.manifest.bucket,
            Key: spec.manifest.key,
            Body: `${JSON.stringify(after, null, 2)}\n`,
            ContentType: 'application/json',
            CacheControl: 'public,max-age=60',
            ServerSideEncryption: 'aws:kms',
            SSEKMSKeyId: spec.manifest.kmsKeyArn,
            ...(before.etag ? { IfMatch: before.etag } : { IfNoneMatch: '*' }),
          }),
        );
      } finally {
        s3.destroy();
      }
    },
  });
  const delivery = 'environment/manifest-delivery';
  const readPublic = async () => {
    const response = await fetch(spec.manifest.publicUrl, { signal: AbortSignal.timeout(30000), cache: 'no-store' });
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new Error(`Public manifest returned HTTP ${response.status}.`);
    }
    const doc = (await response.json()) as DeploymentEnvManifest;
    validateManifest(doc);
    return doc;
  };
  resources.add({
    declaration: {
      id: delivery,
      kind: 'manifest',
      phase: 'publish',
      operation: 'converge',
      dependencies: [id],
      inputs: { url: spec.manifest.publicUrl, distributionId: spec.manifest.distributionId, key: spec.manifest.key },
    },
    observe: async () => {
      const target = await targetDocument((await readManifest(context)).doc);
      const live = await readPublic();
      return {
        state: live ? digest(live) : null,
        applyGuard: target ? digest(target) : null,
        complete: target !== undefined && live !== null && digest(target) === digest(live),
        delta: { publicUrl: spec.manifest.publicUrl, targetDigest: target ? digest(target) : null },
      };
    },
    apply: async () => {
      const target = await targetDocument((await readManifest(context)).doc);
      if (!target) {
        throw new Error('The manifest inputs are incomplete.');
      }
      const cloudfront = new CloudFrontClient({ region: spec.aws.region, credentials: context.credentials });
      try {
        await cloudfront.send(
          new CreateInvalidationCommand({
            DistributionId: spec.manifest.distributionId,
            InvalidationBatch: {
              CallerReference: `desired-${digest(target)}`,
              Paths: { Quantity: 1, Items: [`/${spec.manifest.key}`] },
            },
          }),
        );
        const deadline = Date.now() + 5 * 60 * 1000;
        while (digest(await readPublic()) !== digest(target)) {
          if (Date.now() >= deadline) {
            throw new Error('The public manifest has not converged. Retry the saved publication plan.');
          }
          await new Promise(resolve => setTimeout(resolve, 5000));
        }
      } finally {
        cloudfront.destroy();
      }
    },
  });

  return { id, delivery, intended };
}

export function assertGenerationIdentity(context: DesiredContext, doc: { deployments: Deployment[] } | null): void {
  if (!('mode' in context.spec.contracts)) {
    return;
  }
  const generation = context.spec.contracts.generation;
  for (const entry of doc?.deployments ?? []) {
    if (entry.environmentGeneration !== generation) {
      continue;
    }
    for (const [name, contract] of Object.entries(context.contracts)) {
      if (String(entry[name as keyof Deployment]).toLowerCase() !== contract.address.toLowerCase()) {
        throw new Error(`Environment generation ${generation} already has another ${name}. Declare a new generation.`);
      }
    }
  }
}
