import { type NoirCompiledContract, loadContractArtifact } from '@aztec-labs/aztec.js/abi';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { getContractInstanceFromInstantiationParams } from '@aztec-labs/stdlib/contract';

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { deploymentAztecNode } from '../lib/aztec_node.js';
import { bytes32, cleanCommit, requireValue, root, run, stringField } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { registryL2 } from '../lib/l2.js';
import { type CatalogRef, catalogPath, publishCatalogFile } from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';
import { publishRevision, s3Store } from '../lib/unit_record.js';
import { type UnitResult, liveDeploymentProof, unitResource } from '../lib/unit_result.js';
import { channelUnit } from './channel_record.js';
import { broadcasterSalt } from './derive_broadcaster_salt.js';

// deploy_l2_broadcaster returns once its deployment is checkpointed; proving can lag well behind that.
const checkpointedWaitMs = 10 * 60_000;
const checkpointedPollMs = 30_000;

// Publishes the channel of the completed root: the OperationExecutor of its channel module and the Broadcaster that
// deploy_l2_broadcaster gave as `result`.
export async function publishChannel(
  bucket: string,
  id: string,
  unit: UnitResult,
  result: Record<string, unknown>,
): Promise<CatalogRef> {
  parseUnitId('channel', id);
  const { name: environment, chain } = deployEnvironment();
  // The workflow selects the L2 (select_l2) from the bridge factory of the deployment.
  const l2 = registryL2(chain.registryAddress, stringField(process.env.ROLLUP_VERSION, 'ROLLUP_VERSION'));
  const salt = broadcasterSalt(environment, id);
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const aztecUrl = stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL');
  requireValue(
    Number(run('cast', ['chain-id', '--rpc-url', rpc]).stdout.trim()) === chain.chainId &&
      run('cast', ['block', '0', '--field', 'hash', '--rpc-url', rpc]).stdout.trim().toLowerCase() ===
        chain.genesisHash.toLowerCase(),
    'L1 network differs from the environment chain',
  );
  const executor = unitResource(unit, 'contract', 'operationExecutor');
  const { codeHash } = liveDeploymentProof(rpc, executor, 'OperationExecutor');
  const broadcasterAddress = stringField(result.address, 'Broadcaster address', bytes32);
  requireValue(result.action === 'reused' || result.action === 'deployed', 'invalid Broadcaster deployment');
  if (result.action === 'deployed') {
    stringField(result.txHash, 'Broadcaster transaction hash', bytes32);
    requireValue(result.txStatus === 'checkpointed', 'Broadcaster transaction is not checkpointed');
  }
  requireValue(
    stringField(result.salt, 'Broadcaster salt', bytes32).toLowerCase() === salt.toLowerCase(),
    'Broadcaster deployment used another salt than its channel ID derives',
  );
  // The address the artifact and the derived salt give; the channel ID alone decides where its Broadcaster lives.
  const artifactFile = path.join(root, 'dist/l2_broadcaster/artifacts/Broadcaster.json');
  const artifactValue = loadContractArtifact(JSON.parse(readFileSync(artifactFile, 'utf8')) as NoirCompiledContract);
  requireValue(artifactValue.name === 'Broadcaster', `Expected Broadcaster artifact, found ${artifactValue.name}`);
  const derived = await getContractInstanceFromInstantiationParams(artifactValue, { salt: Fr.fromString(salt) });
  requireValue(
    derived.address.toString().toLowerCase() === broadcasterAddress.toLowerCase(),
    'Broadcaster address differs from the one its channel ID derives',
  );
  const node = deploymentAztecNode(aztecUrl);
  const info = await node.getNodeInfo();
  requireValue(
    info.realProofs &&
      info.l1ChainId === chain.chainId &&
      String(info.rollupVersion) === l2.rollupVersion &&
      info.l1ContractAddresses.rollupAddress.toString().toLowerCase() === l2.rollup.toLowerCase(),
    "Aztec node serves another L2 than the channel's",
  );
  const broadcaster = AztecAddress.fromStringUnsafe(broadcasterAddress);
  // Checkpointed, not proven: publishing doesn't wait for epoch proving.
  let instance = await node.getContract(broadcaster, 'checkpointed');
  for (const deadline = Date.now() + checkpointedWaitMs; !instance && Date.now() < deadline; ) {
    console.error(
      `Waiting for the Broadcaster at the checkpointed tip; checkpointed block ${await node.getBlockNumber('checkpointed')}`,
    );
    await new Promise(resolve => setTimeout(resolve, checkpointedPollMs));
    instance = await node.getContract(broadcaster, 'checkpointed');
  }
  requireValue(
    instance?.address.toString().toLowerCase() === broadcasterAddress.toLowerCase(),
    'Broadcaster is not available at the checkpointed tip',
  );
  requireValue(
    derived.currentContractClassId.toString().toLowerCase() ===
      instance!.currentContractClassId.toString().toLowerCase(),
    'Broadcaster artifact differs from checkpointed contract class',
  );
  const artifact = publishCatalogFile(
    bucket,
    catalogPath(environment, 'artifacts/contracts/l2-broadcaster'),
    artifactFile,
    digest => `${digest}/Broadcaster.json`,
  );
  // A different contract under the same ID is refused; a rerun that reuses both publishes nothing.
  const { ref } = publishRevision(s3Store(bucket, environment), channelUnit, id, {
    stage: 'verified',
    requires: {},
    l1ChainId: chain.chainId,
    l1GenesisHash: chain.genesisHash,
    rollupVersion: l2.rollupVersion,
    rollup: l2.rollup,
    sourceCommit: cleanCommit(),
    executor: { address: executor.address, codeHash, deployment: executor.creationProof },
    broadcaster: {
      address: broadcasterAddress,
      classId: instance!.currentContractClassId.toString(),
      salt,
      artifact,
      verifiedAt: 'checkpointed',
      deployment: result,
    },
  });
  return ref;
}
