import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS } from '@aztec-labs/constants';
import {
  DelayedPublicMutableValues,
  DelayedPublicMutableValuesWithHash,
} from '@aztec-labs/stdlib/delayed-public-mutable';

import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { deploymentAztecNode } from '../lib/aztec_node.js';
import { address, bytes32, parseJson, record, requireValue, stringField } from '../lib/commands.js';
import { oxideConstant } from '../lib/oxide_constants.js';
import {
  type TokenImmutables,
  instanceRecord,
  parseTokenImmutables,
  predictTokenInstance,
} from './token_immutables.js';

type Node = ReturnType<typeof deploymentAztecNode>;
type BlockTag = 'latest' | 'checkpointed';

export function localNetwork(): boolean {
  const value = process.env.AZTEC_LOCAL ?? 'false';
  requireValue(['true', 'false', '1', '0'].includes(value), 'AZTEC_LOCAL must be true or false');
  return value === 'true' || value === '1';
}

// What a bridge recorded about its L2 token: the address, the class it was published with, and the immutables its
// address commits to.
export type ExpectedL2Token = {
  token: string;
  classId: string;
  immutables: TokenImmutables;
  chainId: string;
  rollup: string;
};

// Whether the token's class-update delay is TOKEN_UPDATE_DELAY at `tag`. A port of isOxideTokenLocked in
// yarn-project/oxide-client/src/token.ts. The token locks the delay once, when it is published, so no class
// update can take effect before the delay ends.
export async function isTokenLocked(
  node: Pick<Node, 'getPublicStorageAt'>,
  token: AztecAddress,
  tag: BlockTag,
): Promise<boolean> {
  const registry = AztecAddress.fromNumberUnsafe(CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS);
  const { delayedPublicMutableSlot } = await DelayedPublicMutableValuesWithHash.getContractUpdateSlots(token);
  const values = await DelayedPublicMutableValues.readFromTree(delayedPublicMutableSlot, slot =>
    node.getPublicStorageAt(tag, registry, slot),
  );
  return values.sdc.post === oxideConstant('TOKEN_UPDATE_DELAY');
}

// Checkpointed, not proven: the token is safe to use once its publication and its locked update delay are on L1.
export async function verifyCheckpointedL2Token(node: Node, expected: ExpectedL2Token, local = false) {
  requireValue(bytes32.test(expected.token), 'invalid L2 token address');
  requireValue(bytes32.test(expected.classId), 'invalid L2 token class ID');
  requireValue(/^[1-9][0-9]*$/.test(expected.chainId), 'invalid L1 chain ID');
  requireValue(address.test(expected.rollup), 'invalid Rollup address');
  const immutables = parseTokenImmutables(expected.immutables);

  const info = await node.getNodeInfo();
  requireValue(
    local ? !info.realProofs : info.realProofs,
    local
      ? 'AZTEC_LOCAL cannot be used with an Aztec node that requires real proofs'
      : 'Aztec node is not configured for real proofs',
  );
  requireValue(info.l1ChainId === Number(expected.chainId), 'Aztec node L1 chain differs from manifest');
  requireValue(
    info.l1ContractAddresses.rollupAddress.toString().toLowerCase() === expected.rollup.toLowerCase(),
    'Aztec node Rollup differs from Portal Rollup',
  );

  const predicted = await predictTokenInstance(expected.classId, immutables);
  requireValue(
    predicted.address.toString().toLowerCase() === expected.token.toLowerCase(),
    'L2 token address differs from the address its immutables and class give',
  );
  const live = await node.getContract(predicted.address, 'checkpointed');
  requireValue(live, 'L2 token is absent at the checkpointed tip');
  requireValue(
    isDeepStrictEqual(instanceRecord(live), instanceRecord(predicted)),
    'checkpointed L2 token instance differs from the instance its immutables give',
  );
  requireValue(
    await isTokenLocked(node, predicted.address, 'checkpointed'),
    'checkpointed L2 token has not locked its class-update delay',
  );

  const checkpointedBlock = await node.getBlockNumber('checkpointed');
  return {
    token: expected.token,
    portal: immutables.portal,
    teeRegistry: immutables.teeRegistry,
    rollup: expected.rollup,
    checkpointedBlock,
    classId: live.currentContractClassId.toString(),
    immutablesHash: live.immutablesHash.toString(),
  };
}

// The token a bridge record names, in the shape verifyCheckpointedL2Token takes.
export function expectedL2Token(value: unknown): ExpectedL2Token {
  const bridge = record(value, 'bridge record');
  const l2 = record(bridge.l2Deployment, 'l2Deployment');
  const artifact = record(bridge.l2Artifact, 'l2Artifact');
  requireValue(Number.isSafeInteger(bridge.l1ChainId), 'invalid l1ChainId');
  return {
    token: stringField(bridge.token, 'token', bytes32),
    classId: stringField(artifact.classId, 'l2Artifact.classId', bytes32),
    immutables: parseTokenImmutables(l2.immutables, 'l2Deployment.immutables'),
    chainId: String(bridge.l1ChainId),
    rollup: stringField(bridge.rollup, 'rollup', address),
  };
}

// The L2 token that a bridge's current revision recorded in its l2Deployment. A bridge keeps its token for its life,
// so a rerun takes the token from the record and does not derive a new one. The rebuilt OxideToken artifact must give
// the recorded class ID and the prepared inputs must give the recorded immutables. If one of them differs, this
// fails before the run sends an L2 transaction: a token code change needs a new bridge factory and bridge.
export function recordedL2Token(
  bridgeRecord: unknown,
  builtClassId: string,
  preparedImmutables: TokenImmutables,
): { address: string; classId: string; immutables: TokenImmutables; immutablesHash: string } {
  const bridge = record(bridgeRecord, 'current bridge record');
  const l2 = record(bridge.l2Deployment, 'l2Deployment');
  const recorded = {
    address: stringField(l2.address, 'l2Deployment.address', bytes32),
    classId: stringField(l2.classId, 'l2Deployment.classId', bytes32),
    immutables: parseTokenImmutables(l2.immutables, 'l2Deployment.immutables'),
    immutablesHash: stringField(l2.immutablesHash, 'l2Deployment.immutablesHash', bytes32),
  };
  requireValue(
    recorded.classId.toLowerCase() === builtClassId.toLowerCase(),
    `the rebuilt OxideToken has class ID ${builtClassId}, but the bridge's token ${recorded.address} has class ID ` +
      `${recorded.classId}. A bridge keeps its L2 token; a token code change needs a new bridge factory and bridge.`,
  );
  requireValue(
    isDeepStrictEqual(normalImmutables(recorded.immutables), normalImmutables(preparedImmutables)),
    `the prepared token immutables differ from the immutables of the bridge's token ${recorded.address}. ` +
      'A bridge keeps its L2 token; a change to its Portal, TeeRegistry, metadata or cap needs a new bridge.',
  );
  return recorded;
}

function normalImmutables(immutables: TokenImmutables): TokenImmutables {
  return {
    ...immutables,
    portal: immutables.portal.toLowerCase(),
    teeRegistry: immutables.teeRegistry.toLowerCase(),
  };
}

// check_checkpointed_l2_token BRIDGE_RECORD_JSON: checks the L2 token of a bridge record at the checkpointed tip.
export async function checkCheckpointedL2Token(args: string[]): Promise<void> {
  requireValue(args.length === 1, 'usage: check_checkpointed_l2_token BRIDGE_RECORD_JSON');
  const url = process.env.AZTEC_NODE_URL;
  requireValue(url, 'AZTEC_NODE_URL is required');
  const expected = expectedL2Token(parseJson(readFileSync(args[0]!), 'bridge record'));
  console.log(JSON.stringify(await verifyCheckpointedL2Token(deploymentAztecNode(url), expected)));
}
