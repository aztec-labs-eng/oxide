import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { loadContractArtifact, type NoirCompiledContract } from '@aztec/aztec.js/abi';
import { getContractClassFromArtifact } from '@aztec/stdlib/contract';
import { catalogPath, fetchCatalogJson, parseCatalogRef, publishCatalogFile,
  publishCatalogJson } from './catalog.js';
import { parseCoreReceipt } from './core_receipt.js';
import { deploymentAztecNode } from './lib/aztec_node.js';
import { address, bytes32, cleanCommit, hex40, parseJson, record, requireValue,
  root, run, stringField } from './lib/commands.js';
import { deployEnvironment } from './lib/environment.js';

// deploy_l2_broadcaster returns once its deployment is checkpointed; proving can lag well behind that.
const checkpointedWaitMs = 10 * 60_000;
const checkpointedPollMs = 30_000;

export async function publishOperations(args: string[]): Promise<void> {
  const [coreRefFile, bucket, id, workspace, salt, resultFile, ...extra] = args;
  requireValue(coreRefFile && bucket && id && workspace && salt && resultFile && extra.length === 0,
    'usage: publish_operations CORE_REF BUCKET OPERATIONS_ID WORKSPACE BROADCASTER_SALT BROADCASTER_RESULT');
  requireValue(/^[a-z][a-z0-9-]*[a-z0-9]$/.test(id) && bytes32.test(salt),
    'invalid operations ID or Broadcaster salt');
  const environment = deployEnvironment().name;
  const ref = parseCatalogRef(parseJson(readFileSync(coreRefFile), 'core ref'), environment, 'deployments/bridge/');
  const core = parseCoreReceipt(fetchCatalogJson(bucket, ref));
  requireValue(core.schemaVersion === 3 && core.target && core.environment === environment,
    `operations require a ${environment} core receipt with target reference`);
  requireValue(ref.path === catalogPath(environment,
    `deployments/bridge/${core.bridgeId}/${ref.sha256}.json`), 'invalid core path');
  const target = record(fetchCatalogJson(bucket, core.target), 'target');
  requireValue(target.environment === environment && `brg-${environment}-${target.id}` === core.bridgeId &&
    target.chainId === core.l1ChainId && target.genesisHash === core.l1GenesisHash &&
    target.rollupVersion === core.rollupVersion && String(target.rollup).toLowerCase() === core.rollup.toLowerCase(),
  'operations target differs from core');
  requireValue(workspace === `${environment}__${id}`, 'operations workspace differs from environment and ID');
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const aztecUrl = stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL');
  requireValue(rpc.length > 0 && aztecUrl.length > 0, 'L1 and Aztec RPCs are required');
  requireValue(Number(run('cast', ['chain-id', '--rpc-url', rpc]).stdout.trim()) === core.l1ChainId &&
    run('cast', ['block', '0', '--field', 'hash', '--rpc-url', rpc]).stdout.trim().toLowerCase() ===
      core.l1GenesisHash.toLowerCase(), 'L1 network differs from target');
  const backend = run('bash', [path.join(root, 'tools/deploy/bash/etherplan/etherplan_backend_config.sh'),
    'l1-operations', workspace]).stdout.trim();
  const etherplan = path.join(root, 'node_modules/etherplan/dist/cli.js');
  const project = path.join(root, 'etherplan/l1-operations');
  const output = record(parseJson(run(process.execPath, [etherplan, 'output', '--workspace', workspace,
    '--backend', backend], { cwd: project }).stdout, 'operations output'), 'operations output');
  const chain = record(output.chain, 'operations chain');
  requireValue(Number(chain.id) === core.l1ChainId && String(chain.genesisHash).toLowerCase() ===
    core.l1GenesisHash.toLowerCase(), 'operations Etherplan state belongs to another chain');
  const addresses = record(output.addresses, 'operations addresses');
  const executorAddress = stringField(addresses['contract:operationExecutor'], 'executor address', address);
  const codeHash = stringField(run('cast', ['codehash', executorAddress, '--rpc-url', rpc]).stdout.trim(),
    'executor code hash', bytes32);
  const plan = record(parseJson(readFileSync(path.join(project, `.etherplan/${workspace}/plan.json`)),
    'verified operations plan'), 'verified operations plan');
  requireValue(Array.isArray(plan.resources), 'operations plan has no resources');
  const resource = plan.resources.map(r => record(r, 'resource')).find(r =>
    r.id === 'contract:operationExecutor');
  requireValue(resource?.action === 'reuse', 'executor was not verified by repeat plan');
  const proof = record(record(resource.observation, 'executor observation').creationProof,
    'executor creation proof');
  requireValue(String(proof.address).toLowerCase() === executorAddress.toLowerCase() &&
    String(proof.codeHash).toLowerCase() === codeHash.toLowerCase(),
  'executor creation proof differs from live contract');
  const result = record(parseJson(readFileSync(resultFile), 'Broadcaster deployment'), 'Broadcaster deployment');
  const broadcasterAddress = stringField(result.address, 'Broadcaster address', bytes32);
  requireValue(result.action === 'reused' || result.action === 'deployed', 'invalid Broadcaster deployment');
  if (result.action === 'deployed') {
    stringField(result.txHash, 'Broadcaster transaction hash', bytes32);
    requireValue(result.txStatus === 'checkpointed', 'Broadcaster transaction is not checkpointed');
  }
  const node = deploymentAztecNode(aztecUrl);
  const info = await node.getNodeInfo();
  requireValue(info.realProofs && info.l1ChainId === core.l1ChainId &&
    info.l1ContractAddresses.rollupAddress.toString().toLowerCase() === core.rollup.toLowerCase(),
  'Aztec node differs from target');
  const broadcaster = AztecAddress.fromStringUnsafe(broadcasterAddress);
  // Checkpointed, not proven: publishing doesn't wait for epoch proving.
  let instance = await node.getContract(broadcaster, 'checkpointed');
  for (const deadline = Date.now() + checkpointedWaitMs; !instance && Date.now() < deadline;) {
    console.error(`Waiting for the Broadcaster at the checkpointed tip; checkpointed block ${await node.getBlockNumber('checkpointed')}`);
    await new Promise(resolve => setTimeout(resolve, checkpointedPollMs));
    instance = await node.getContract(broadcaster, 'checkpointed');
  }
  requireValue(instance?.address.toString().toLowerCase() === broadcasterAddress.toLowerCase(),
    'Broadcaster is not available at the checkpointed tip');
  const artifactFile = path.join(root, 'dist/l2_broadcaster/artifacts/Broadcaster.json');
  const artifactValue = loadContractArtifact(JSON.parse(readFileSync(artifactFile, 'utf8')) as NoirCompiledContract);
  requireValue(artifactValue.name === 'Broadcaster' &&
    (await getContractClassFromArtifact(artifactValue)).id.toString().toLowerCase() ===
      instance!.currentContractClassId.toString().toLowerCase(),
  'Broadcaster artifact differs from checkpointed contract class');
  const artifact = publishCatalogFile(bucket, catalogPath(environment, 'artifacts/contracts/l2-broadcaster'),
    artifactFile,
    digest => `${digest}/Broadcaster.json`);
  const receipt = {
    schemaVersion: 1, stage: 'verified', environment, operationsId: id,
    bridgeId: core.bridgeId, target: core.target, l1ChainId: core.l1ChainId,
    l1GenesisHash: core.l1GenesisHash, rollup: core.rollup,
    sourceCommit: cleanCommit(),
    executor: { address: executorAddress, codeHash, deployment: proof },
    broadcaster: { address: broadcasterAddress, classId: instance!.currentContractClassId.toString(),
      salt, artifact, verifiedAt: 'checkpointed', deployment: result },
  };
  const published = publishCatalogJson(bucket, environment, `deployments/operations/${id}`, receipt);
  console.log(JSON.stringify(published, null, 2));
}
