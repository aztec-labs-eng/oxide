import type { AztecNode } from '@aztec/aztec.js/node';
import { createLogger } from '@aztec/foundation/log';

import { type AztecNodeEndpoint, createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';

import { GetSecretValueCommand, type SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, type SSMClient } from '@aws-sdk/client-ssm';

import { type CheckResult, type LabelFailure, labelFailure } from './checks.js';
import type { Deployment, DeploymentManifest } from './deployment_manifest.js';

const NODE_URL_KEY = 'aztec-node-url';
const NODE_API_KEY_SUFFIX = '/aztec-node-api-key';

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
>;

export type NodesByLabel = Map<string, ObserverNode>;

export type BlockTag = 'proposed' | 'proven' | 'finalized';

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
  versionsParameterPrefix: string;
  skipLabels?: ReadonlySet<string>;
  create?: (endpoint: AztecNodeEndpoint) => ObserverNode;
}

interface SecretRef {
  name: string;
  version: string;
}

interface NodeEndpoint {
  url: string;
  apiKey?: SecretRef;
}

export async function connectManifestNodes(
  manifest: DeploymentManifest,
  source: NodeSource,
): Promise<CheckResult<NodesByLabel>> {
  const failures: LabelFailure[] = [];
  const skip = source.skipLabels ?? new Set<string>();
  const deployments = manifest.deployments.filter(deployment => !skip.has(deployment.label));
  for (const deployment of manifest.deployments) {
    if (skip.has(deployment.label)) {
      log.info(`label ${deployment.label} is in the L2 skip list; the L2 checks skip it`);
    }
  }
  const endpoints = await readEndpoints(deployments, source, failures);
  const resolved = await resolveApiKeys(endpoints, source.secrets, failures);
  const nodes = createClients(resolved, source.create ?? createNodeClient, failures);
  await verifyRollups(nodes, deployments, failures);
  return { value: nodes, failures };
}

async function readEndpoints(
  deployments: Deployment[],
  source: NodeSource,
  failures: LabelFailure[],
): Promise<Map<string, NodeEndpoint>> {
  const endpoints = new Map<string, NodeEndpoint>();
  const settled = await Promise.allSettled(deployments.map(deployment => readEndpoint(source, deployment.label)));
  settled.forEach((result, index) => {
    const { label } = deployments[index];
    if (result.status === 'rejected') {
      failures.push(labelFailure(label, result.reason));
    } else {
      endpoints.set(label, result.value);
    }
  });
  return endpoints;
}

async function readEndpoint(source: NodeSource, label: string): Promise<NodeEndpoint> {
  const prefix = source.versionsParameterPrefix;
  const name = `${prefix}/${label}/desired-runtime`;
  const raw = await readParameter(source.ssm, name);
  if (raw === undefined) {
    throw new Error(`label ${label} has no ${name}`);
  }
  const document = parseRuntimeDocument(raw, name);
  const url = document.values[`${prefix}/${label}/${NODE_URL_KEY}`];
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
    throw new Error(`${name} has no ${NODE_URL_KEY} value`);
  }
  return { url, apiKey: apiKeyRef(document, name) };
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

function parseRuntimeDocument(
  raw: string,
  name: string,
): { values: Record<string, unknown>; secrets: Record<string, unknown> } {
  const document = JSON.parse(raw) as { values?: unknown; secrets?: unknown } | null;
  if (!isRecord(document) || !isRecord(document.values) || !isRecord(document.secrets)) {
    throw new Error(`${name} is not a desired runtime document`);
  }
  return { values: document.values, secrets: document.secrets };
}

function apiKeyRef(document: { secrets: Record<string, unknown> }, name: string): SecretRef | undefined {
  const key = Object.keys(document.secrets).find(entry => entry.endsWith(NODE_API_KEY_SUFFIX));
  if (key === undefined) {
    return undefined;
  }
  const ref = document.secrets[key] as { service?: unknown; name?: unknown; version?: unknown };
  if (ref.service !== 'secrets-manager' || typeof ref.name !== 'string' || typeof ref.version !== 'string') {
    throw new Error(`${name} has an invalid ${key} secret reference`);
  }
  return { name: ref.name, version: ref.version };
}

async function resolveApiKeys(
  endpoints: Map<string, NodeEndpoint>,
  secrets: Pick<SecretsManagerClient, 'send'>,
  failures: LabelFailure[],
): Promise<Map<string, AztecNodeEndpoint>> {
  const refs = new Map<string, SecretRef>();
  for (const endpoint of endpoints.values()) {
    if (endpoint.apiKey !== undefined) {
      refs.set(secretId(endpoint.apiKey), endpoint.apiKey);
    }
  }
  const ids = [...refs.keys()];
  const settled = await Promise.allSettled(ids.map(id => readApiKey(secrets, refs.get(id)!)));
  const resolved = new Map<string, AztecNodeEndpoint>();
  for (const [label, endpoint] of endpoints) {
    const ref = endpoint.apiKey;
    if (ref === undefined) {
      resolved.set(label, { url: endpoint.url });
      continue;
    }
    const key = settled[ids.indexOf(secretId(ref))];
    if (key.status === 'rejected') {
      failures.push(labelFailure(label, key.reason));
    } else {
      resolved.set(label, { url: endpoint.url, apiKey: key.value });
    }
  }
  return resolved;
}

function secretId(ref: SecretRef): string {
  return `${ref.name}@${ref.version}`;
}

async function readApiKey(secrets: Pick<SecretsManagerClient, 'send'>, ref: SecretRef): Promise<string | undefined> {
  const result = await secrets.send(new GetSecretValueCommand({ SecretId: ref.name, VersionId: ref.version }));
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
