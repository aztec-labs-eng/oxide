import type { AztecNode } from '@aztec-labs/aztec.js/node';
import { createLogger } from '@aztec-labs/foundation/log';

import { type AztecNodeEndpoint, createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';

import { GetSecretValueCommand, type SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, type SSMClient } from '@aws-sdk/client-ssm';

import { type CheckResult, type LabelFailure, labelFailure } from './checks.js';
import type { Deployment, DeploymentManifest } from './deployment_manifest.js';

const L2_NODE_URL_NAME = 'L2_AZTEC_NODE_URL';
const NODE_URL_NAME = 'AZTEC_NODE_URL';

const log = createLogger('oxide:l1-observer:aztec-node');

export type ObserverNode = Pick<
  AztecNode,
  | 'getBlockData'
  | 'getNodeInfo'
  | 'getL1Constants'
  | 'getPrivateLogsByTags'
  | 'getPublicLogsByTags'
  | 'getTxByHash'
  | 'getCheckpoint'
  | 'getCurrentMinFees'
  | 'getPredictedMinFees'
>;

export type NodesByLabel = Map<string, ObserverNode>;

export function labelsByNode(nodes: NodesByLabel): Array<{ node: ObserverNode; labels: string[] }> {
  const grouped = new Map<ObserverNode, string[]>();
  for (const [label, node] of nodes) {
    grouped.set(node, [...(grouped.get(node) ?? []), label]);
  }
  return [...grouped].map(([node, labels]) => ({ node, labels }));
}

export type BlockTag = 'proposed' | 'checkpointed' | 'proven' | 'finalized';

export async function readBlock(
  node: ObserverNode,
  tag: BlockTag,
): Promise<{ blockNumber: number; timestamp: bigint }> {
  const block = await node.getBlockData(tag);
  if (block === undefined) {
    throw new Error(`the node has no ${tag} L2 block`);
  }
  const { blockNumber, timestamp } = block.header.globalVariables;
  return { blockNumber, timestamp };
}

export interface NodeSource {
  ssm: Pick<SSMClient, 'send'>;
  secrets: Pick<SecretsManagerClient, 'send'>;
  deployParameterPrefix: string;
  apiKeySecretId: string;
  create?: (endpoint: AztecNodeEndpoint) => ObserverNode;
}

export async function connectManifestNodes(
  manifest: DeploymentManifest,
  source: NodeSource,
): Promise<CheckResult<NodesByLabel>> {
  const failures: LabelFailure[] = [];
  const urls = await readNodeUrls(manifest.deployments, source, failures);
  const resolved = await resolveApiKey(urls, source, failures);
  const nodes = createClients(resolved, source.create ?? createNodeClient, failures);
  await verifyRollups(nodes, manifest.deployments, failures);
  return { value: nodes, failures };
}

async function readNodeUrls(
  deployments: Deployment[],
  source: NodeSource,
  failures: LabelFailure[],
): Promise<Map<string, string>> {
  const versions = [...new Set(deployments.map(deployment => deployment.rollupVersion))];
  const settled = await Promise.allSettled(versions.map(version => readNodeUrl(source, version)));
  const urls = new Map<string, string>();
  for (const deployment of new Map(deployments.map(item => [item.label, item])).values()) {
    const { label } = deployment;
    const result = settled[versions.indexOf(deployment.rollupVersion)];
    if (result.status === 'rejected') {
      failures.push(labelFailure(label, result.reason));
    } else if (result.value === undefined) {
      log.info(`label ${label} has no Aztec node URL parameter; the L2 checks skip it`);
    } else {
      urls.set(label, result.value);
    }
  }
  return urls;
}

async function readNodeUrl(source: NodeSource, rollupVersion: string): Promise<string | undefined> {
  const prefix = source.deployParameterPrefix;
  for (const name of [`${prefix}/l2/${rollupVersion}/${L2_NODE_URL_NAME}`, `${prefix}/${NODE_URL_NAME}`]) {
    const url = await readParameter(source.ssm, name);
    if (url === undefined) {
      continue;
    }
    if (!/^https?:\/\//.test(url)) {
      throw new Error(`${name} is not an HTTP(S) URL`);
    }
    return url;
  }
  return undefined;
}

async function readParameter(ssm: Pick<SSMClient, 'send'>, name: string): Promise<string | undefined> {
  try {
    const result = await ssm.send(new GetParameterCommand({ Name: name }));
    return result.Parameter?.Value;
  } catch (error) {
    if ((error as { name?: string }).name === 'ParameterNotFound') {
      return undefined;
    }
    throw error;
  }
}

async function resolveApiKey(
  urls: Map<string, string>,
  source: NodeSource,
  failures: LabelFailure[],
): Promise<Map<string, AztecNodeEndpoint>> {
  const resolved = new Map<string, AztecNodeEndpoint>();
  if (urls.size === 0) {
    return resolved;
  }
  let apiKey: string | undefined;
  try {
    apiKey = await readApiKey(source.secrets, source.apiKeySecretId);
  } catch (error) {
    failures.push(...[...urls.keys()].map(label => labelFailure(label, error)));
    return resolved;
  }
  for (const [label, url] of urls) {
    resolved.set(label, apiKey === undefined ? { url } : { url, apiKey });
  }
  return resolved;
}

async function readApiKey(secrets: Pick<SecretsManagerClient, 'send'>, secretId: string): Promise<string | undefined> {
  const result = await secrets.send(new GetSecretValueCommand({ SecretId: secretId }));
  return result.SecretString?.trim() || undefined;
}

function createClients(
  endpoints: Map<string, AztecNodeEndpoint>,
  create: (endpoint: AztecNodeEndpoint) => ObserverNode,
  failures: LabelFailure[],
): NodesByLabel {
  const byEndpoint = new Map<string, ObserverNode>();
  const nodes: NodesByLabel = new Map();
  for (const [label, endpoint] of endpoints) {
    const id = `${endpoint.url}|${endpoint.apiKey ?? ''}`;
    try {
      let node = byEndpoint.get(id);
      if (node === undefined) {
        node = create(endpoint);
        byEndpoint.set(id, node);
      }
      nodes.set(label, node);
    } catch (error) {
      failures.push(labelFailure(label, error));
    }
  }
  return nodes;
}

async function verifyRollups(nodes: NodesByLabel, deployments: Deployment[], failures: LabelFailure[]): Promise<void> {
  const distinct = [...new Set(nodes.values())];
  const settled = await Promise.allSettled(distinct.map(node => node.getNodeInfo().then(info => info.rollupVersion)));
  for (const deployment of deployments) {
    const node = nodes.get(deployment.label);
    if (node === undefined) {
      continue;
    }
    const error = rollupError(settled[distinct.indexOf(node)], deployment);
    if (error !== undefined) {
      nodes.delete(deployment.label);
      failures.push(labelFailure(deployment.label, error));
    }
  }
}

function rollupError(result: PromiseSettledResult<number>, deployment: Deployment): unknown {
  if (result.status === 'rejected') {
    return result.reason;
  }
  if (String(result.value) !== deployment.rollupVersion) {
    return new Error(`node serves rollup ${result.value}; the entry is bound to rollup ${deployment.rollupVersion}`);
  }
  return undefined;
}
