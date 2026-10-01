import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { loadContractArtifact, type NoirCompiledContract } from '@aztec/aztec.js/abi';
import { Fr } from '@aztec/aztec.js/fields';
import { getContractInstanceFromInstantiationParams } from '@aztec/stdlib/contract';
import { catalogPath, parseCatalogRef, publishCatalogFile } from './catalog.js';
import { deploymentAztecNode } from './lib/aztec_node.js';
import { address, bytes32, cleanCommit, hex40, parseJson, record, requireValue,
  root, run, stringField } from './lib/commands.js';
import { deployEnvironment, environmentChain, requireChain } from './lib/environment.js';
import { parseUnitId } from './lib/unit_id.js';
import { unitSalt } from './lib/unit_salt.js';
import { publishRevision, s3Store, type UnitRecord, type UnitSpec } from './unit_record.js';

// deploy_l2_broadcaster returns once its deployment is checkpointed; proving can lag well behind that.
const checkpointedWaitMs = 10 * 60_000;
const checkpointedPollMs = 30_000;

type Json = Record<string, unknown>;
export type ChannelBody = Json & {
  executor: Json & { address: string; codeHash: string };
  broadcaster: Json & { address: string; classId: string };
};
export type ChannelReceipt = UnitRecord<ChannelBody>;

// A channel serves its environment's chain, not a bridge: neither contract knows about one, so every
// bridge on the chain can use the same pair. Its anchor is the two contracts.
export const channelUnit: UnitSpec<ChannelBody> = {
  kind: 'channel',
  stages: ['verified'],
  anchoredBy: [],
  fixed: body => ({ executor: { address: body.executor.address, codeHash: body.executor.codeHash },
    broadcaster: { address: body.broadcaster.address, classId: body.broadcaster.classId } }),
  // A rerun that reuses both contracts publishes nothing.
  facts: body => channelUnit.fixed(body),
  parseBody: (r, { environment }) => {
    requireChain(environmentChain(environment), r, 'channel is on another chain');
    const executor = record(r.executor, 'executor');
    const broadcaster = record(r.broadcaster, 'broadcaster');
    requireValue(broadcaster.verifiedAt === 'checkpointed', 'Broadcaster is not checkpointed');
    parseCatalogRef(broadcaster.artifact, environment, 'artifacts/contracts/l2-broadcaster/');
    return {
      ...r,
      executor: { ...executor, address: stringField(executor.address, 'executor address', address),
        codeHash: stringField(executor.codeHash, 'executor code hash', bytes32) },
      broadcaster: { ...broadcaster, address: stringField(broadcaster.address, 'Broadcaster address', bytes32),
        classId: stringField(broadcaster.classId, 'Broadcaster class ID', bytes32) },
    };
  },
};

// The public Aztec salt of one channel's Broadcaster in one environment. The Broadcaster is a universal deployment
// with no constructor arguments, so its address follows from this salt and the artifact alone.
export function broadcasterSalt(environment: string, channelId: string): string {
  return unitSalt('broadcaster', environment, 'channel', channelId);
}

export async function publishChannel(args: string[]): Promise<void> {
  const [bucket, id, workspace, resultFile, ...extra] = args;
  requireValue(bucket && id && workspace && resultFile && extra.length === 0,
    'usage: publish_channel BUCKET CHANNEL_ID WORKSPACE BROADCASTER_RESULT');
  parseUnitId('channel', id);
  const { name: environment, chain } = deployEnvironment();
  const salt = broadcasterSalt(environment, id);
  requireValue(workspace === `${environment}__${id}`, 'channel workspace differs from environment and ID');
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const aztecUrl = stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL');
  requireValue(rpc.length > 0 && aztecUrl.length > 0, 'L1 and Aztec RPCs are required');
  requireValue(Number(run('cast', ['chain-id', '--rpc-url', rpc]).stdout.trim()) === chain.chainId &&
    run('cast', ['block', '0', '--field', 'hash', '--rpc-url', rpc]).stdout.trim().toLowerCase() ===
      chain.genesisHash.toLowerCase(), 'L1 network differs from the environment chain');
  const backend = run('bash', [path.join(root, 'tools/deploy/bash/etherplan/etherplan_backend_config.sh'),
    'l1-operations', workspace]).stdout.trim();
  const etherplan = path.join(root, 'node_modules/etherplan/dist/cli.js');
  const project = path.join(root, 'etherplan/l1-operations');
  const output = record(parseJson(run(process.execPath, [etherplan, 'output', '--workspace', workspace,
    '--backend', backend], { cwd: project }).stdout, 'channel output'), 'channel output');
  const state = record(output.chain, 'channel chain');
  requireValue(Number(state.id) === chain.chainId && String(state.genesisHash).toLowerCase() ===
    chain.genesisHash.toLowerCase(), 'channel Etherplan state belongs to another chain');
  const addresses = record(output.addresses, 'channel addresses');
  const executorAddress = stringField(addresses['contract:operationExecutor'], 'executor address', address);
  const codeHash = stringField(run('cast', ['codehash', executorAddress, '--rpc-url', rpc]).stdout.trim(),
    'executor code hash', bytes32);
  const plan = record(parseJson(readFileSync(path.join(project, `.etherplan/${workspace}/plan.json`)),
    'verified channel plan'), 'verified channel plan');
  requireValue(Array.isArray(plan.resources), 'channel plan has no resources');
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
  requireValue(stringField(result.salt, 'Broadcaster salt', bytes32).toLowerCase() === salt.toLowerCase(),
    'Broadcaster deployment used another salt than its channel ID derives');
  // The address the artifact and the derived salt give; the channel ID alone decides where its Broadcaster lives.
  const artifactFile = path.join(root, 'dist/l2_broadcaster/artifacts/Broadcaster.json');
  const artifactValue = loadContractArtifact(JSON.parse(readFileSync(artifactFile, 'utf8')) as NoirCompiledContract);
  requireValue(artifactValue.name === 'Broadcaster', `Expected Broadcaster artifact, found ${artifactValue.name}`);
  const derived = await getContractInstanceFromInstantiationParams(artifactValue, { salt: Fr.fromString(salt) });
  requireValue(derived.address.toString().toLowerCase() === broadcasterAddress.toLowerCase(),
    'Broadcaster address differs from the one its channel ID derives');
  const node = deploymentAztecNode(aztecUrl);
  const info = await node.getNodeInfo();
  requireValue(info.realProofs && info.l1ChainId === chain.chainId &&
    String(info.rollupVersion) === chain.rollupVersion &&
    info.l1ContractAddresses.rollupAddress.toString().toLowerCase() === chain.rollup.toLowerCase(),
  'Aztec node differs from the environment chain');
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
  requireValue(derived.currentContractClassId.toString().toLowerCase() ===
      instance!.currentContractClassId.toString().toLowerCase(),
  'Broadcaster artifact differs from checkpointed contract class');
  const artifact = publishCatalogFile(bucket, catalogPath(environment, 'artifacts/contracts/l2-broadcaster'),
    artifactFile,
    digest => `${digest}/Broadcaster.json`);
  // A different contract under the same ID is refused; a rerun that reuses both publishes nothing.
  const { ref } = publishRevision(s3Store(bucket, environment), channelUnit, id, {
    stage: 'verified', requires: {},
    l1ChainId: chain.chainId, l1GenesisHash: chain.genesisHash, rollupVersion: chain.rollupVersion,
    rollup: chain.rollup,
    sourceCommit: cleanCommit(),
    executor: { address: executorAddress, codeHash, deployment: proof },
    broadcaster: { address: broadcasterAddress, classId: instance!.currentContractClassId.toString(),
      salt, artifact, verifiedAt: 'checkpointed', deployment: result },
  });
  console.log(JSON.stringify(ref, null, 2));
}
