import type { Plan } from 'etherplan';
import path from 'node:path';

import { bridgeFacts, publishBridgeFacts, readBridge, unchangedBridge } from '../bridge/bridge_receipt.js';
import { isVerifiedSeed, readSeedDocument } from '../bridge/parse_bridge_seed.js';
import { verifyPortalCreation } from '../bridge/portal_binding.js';
import { l2TokenArtifactRef, publishL2TokenArtifact } from '../bridge/publish_l2_token_artifact.js';
import { bridgeSeedRef, publishBridgeSeed } from '../bridge/publish_seed.js';
import { parseVerificationDeployment } from '../bridge/verification.js';
import {
  bridgeFactoryFacts,
  bridgeFactorySeedRef,
  publishBridgeFactoryFacts,
  publishBridgeFactorySeed,
  unchangedBridgeFactory,
} from '../bridge_factory/bridge_factory_receipt.js';
import {
  address,
  bytes32,
  cleanCommit,
  readJson,
  record,
  requireIgnoredOutput,
  requireValue,
  root,
  stringField,
  writeJson,
} from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { l1Rpc } from '../lib/l2.js';
import { type CatalogRef, fileSha256 } from '../lib/s3_catalog_store.js';
import { s3Store } from '../lib/unit_record.js';
import { liveDeploymentProof, recordedDeploymentProof, unitResource } from '../lib/unit_result.js';
import { rootSelection, verifiedPortalFactoryKey } from './prepare_root_inputs.js';
import { readRootState, requireRootResult, unitResult } from './root_result.js';

// publish_root_records ROOT_INPUTS_JSON ROOT_PLAN_JSON OUTPUT_DIR RELEASES_BUCKET: publishes the record
// of each unit of a deployment from the completed result of its root, and writes the references to
// OUTPUT_DIR/record-refs.json. ROOT_INPUTS_JSON is the evidence of prepare_root_inputs, and ROOT_PLAN_JSON is the
// plan that the run applied. Owner-call receipts come from the completed root state. The bridges take the reference
// of the bridge factory that this run published. A rerun publishes no revision for a unit whose facts did not change.
export async function publishRootRecords(args: string[]): Promise<void> {
  const [inputsFile, planFile, directory, bucket, ...extra] = args;
  requireValue(
    inputsFile && planFile && directory && bucket && extra.length === 0,
    'usage: publish_root_records ROOT_INPUTS_JSON ROOT_PLAN_JSON OUTPUT_DIR RELEASES_BUCKET',
  );
  const out = requireIgnoredOutput(directory, 'root output directory');
  const inputs = readJson(inputsFile, 'root inputs');
  const plan = readJson(planFile, 'root plan') as unknown as Plan;
  const { name: environment, chain } = deployEnvironment();
  requireValue(inputs.environment === environment, 'the root inputs belong to another environment');
  const sourceCommit = cleanCommit();
  requireValue(inputs.sourceCommit === sourceCommit, 'the root inputs were prepared from another source commit');
  requireValue(
    plan.chain.id === chain.chainId && plan.chain.genesisHash.toLowerCase() === chain.genesisHash.toLowerCase(),
    'the root plan belongs to another chain than the environment',
  );
  const state = requireRootResult(plan, await readRootState(environment, plan.chain));
  const unit = (module: string, key?: string) => unitResult(plan, state, module, key);
  const evidence = (name: string, key?: string) => {
    const all = record(inputs[name], `${name} evidence`);
    return key === undefined ? all : record(all[key], `${name} evidence of ${key}`);
  };
  const selection = rootSelection(inputs.selection);
  const store = s3Store(bucket, environment);
  const rpc = l1Rpc();

  const factoryEvidence = evidence('bridgeFactory');
  const vk = (circuit: string) => fileSha256(path.join(root, 'dist/refund_verifiers/keys', circuit, 'vk'));
  const factorySeedHash = stringField(factoryEvidence.seedSha256, 'seed hash');
  const factoryInputs = {
    evidence: factoryEvidence,
    unit: unit('bridgeFactory'),
    chainId: chain.chainId,
    vks: {
      frozenNotes: vk('frozen_notes_refund'),
      frozenDeposits: vk('frozen_deposits_refund'),
      unprocessedDeposit: vk('unprocessed_deposit_refund'),
    },
    sourceCommit,
  };
  // The facts of the factory come from the root result. A factory with a revision is compared with it first, with no
  // proof read again on the chain and no upload. The run verifies and publishes only a factory that differs.
  const factory = bridgeFactoryFacts({
    ...factoryInputs,
    seed: bridgeFactorySeedRef(selection.factoryId, factorySeedHash),
    proofOf: recordedDeploymentProof,
  });
  const factoryRef =
    (factoryEvidence.previous === null ? undefined : unchangedBridgeFactory(factory, bucket)) ??
    publishBridgeFactoryFacts(
      bridgeFactoryFacts({
        ...factoryInputs,
        seed: publishBridgeFactorySeed(selection.factoryId, bucket, factorySeedHash),
        proofOf: (contract, name) => liveDeploymentProof(rpc, contract, name),
      }),
      bucket,
    );

  const bridgeRefs: Record<string, CatalogRef> = {};
  for (const [key, id] of Object.entries(selection.bridgeIds)) {
    const bridge = evidence('bridges', key);
    const binding = record(evidence('externalBindings', 'bridges')[key], `Portal binding of ${key}`);
    const seed = readSeedDocument(environment, id, selection.factoryId).deployment;
    // A verified bridge has its Portal in a verifiedPortal module and its periphery in a verifiedBridge module. The
    // VerifiedPortalFactory of the bridge factory is in the one verifiedPortalFactory module.
    const verified = isVerifiedSeed(seed);
    const portalUnit = unit(verified ? 'verifiedPortal' : 'portal', key);
    const portal = stringField(binding.portal, `Portal of ${key}`, address);
    requireValue(
      unitResource(portalUnit, 'contract', 'portal').address.toLowerCase() === portal.toLowerCase(),
      `the root result has another Portal for ${key} than its binding`,
    );
    const stored = bridge.previous === null ? undefined : readBridge(store, bridge.previous);
    const seedHash = stringField(bridge.seedSha256, 'seed hash');
    const artifact = path.join(root, 'dist/l2_token/artifacts/OxideToken.json');
    const classId = stringField(
      record(bridge.l2Deployment, `L2 deployment of ${key}`).classId,
      'L2 token class ID',
      bytes32,
    );
    const inputs = {
      factory,
      evidence: bridge,
      binding,
      txAmountCap: seed.txAmountCap,
      unit: unit(verified ? 'verifiedBridge' : 'bridge', key),
      rpc,
      ...(verified
        ? {
            verifiedPortalFactory: unitResource(
              unit('verifiedPortalFactory', verifiedPortalFactoryKey),
              'contract',
              'portalFactory',
            ),
          }
        : {}),
    };
    // A bridge with a revision is compared with it first. Its facts then come from the root result, with no proof
    // read again on the chain and no upload. The run verifies and publishes only a bridge that differs.
    const unchanged =
      stored &&
      (await unchangedBridge(
        bridgeFacts({
          ...inputs,
          portalDeployment: stored.portalDeployment,
          seed: bridgeSeedRef(id, selection.factoryId, seedHash),
          l2Artifact: await l2TokenArtifactRef(artifact, classId),
          proofOf: recordedDeploymentProof,
        }),
        bucket,
      ));
    if (unchanged) {
      bridgeRefs[key] = unchanged;
      continue;
    }
    // A bridge with a revision keeps the creation transaction that the revision recorded. The creator call of the
    // root made a fresh Portal, and the root result has the transaction of that call.
    const creator = stored
      ? stored.portalDeployment.transactionHash
      : unitResource(portalUnit, 'call', 'deployPortal').transactions.at(-1);
    requireValue(creator, `the root result has no creator transaction for the Portal of ${id}`);
    const portalDeployment = verifyPortalCreation(
      rpc,
      creator,
      {
        portal,
        underlying: seed.underlyingAddress,
        l2Token: stringField(binding.l2Token, `L2 token of ${key}`, bytes32),
        ...(verified
          ? {
              portalFactory: inputs.verifiedPortalFactory!.address,
              txAmountCap: seed.txAmountCap,
              depositAuth: parseVerificationDeployment(bridge.verification, `verification of ${key}`).depositAuth
                .address,
            }
          : {
              portalFactory: String(factory.portalFactory),
              txAmountCap: seed.txAmountCap,
              rate: seed.rate,
              globalLimit: seed.globalLimit,
            }),
      },
      stringField(binding.portalCodeHash, `Portal code hash of ${key}`, bytes32),
    );
    const facts = bridgeFacts({
      ...inputs,
      portalDeployment,
      seed: publishBridgeSeed(id, selection.factoryId, bucket, seedHash),
      l2Artifact: await publishL2TokenArtifact(artifact, bucket, classId),
      proofOf: (contract, name) => liveDeploymentProof(rpc, contract, name),
    });
    bridgeRefs[key] = await publishBridgeFacts(facts, bucket);
  }

  // The names of the outputs of the root job.
  const refs = { bridge_factory_ref: factoryRef, bridge_refs: bridgeRefs };
  writeJson(path.join(out, 'record-refs.json'), refs);
  console.log(JSON.stringify(refs, null, 2));
}
