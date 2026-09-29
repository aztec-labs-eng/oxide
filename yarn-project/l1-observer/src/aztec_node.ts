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
  'getBlockData' | 'getNodeInfo' | 'getL1Constants' | 'getPrivateLogsByTags' | 'getPublicLogsByTags' | 'getTxByHash'
>;

export type NodesByLabel = Map<string, ObserverNode>;

export interface NodeSource {
  ssm: Pick<SSMClient, 'send'>;
  secrets: Pick<SecretsManagerClient, 'send'>;
  versionsParameterPrefix: string;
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
  const endpoints = await readEndpoints(manifest.deployments, source, failures);
  const resolved = await resolveApiKeys(endpoints, source.secrets, failures);
  const nodes = createClients(resolved, source.create ?? createNodeClient, failures);
  await verifyRollups(nodes, manifest.deployments, failures);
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
    } else if (result.value !== undefined) {
      endpoints.set(label, result.value);
    }
  });
  return endpoints;
}

async function readEndpoint(source: NodeSource, label: string): Promise<NodeEndpoint | undefined> {
  const prefix = source.versionsParameterPrefix;
  const name = `${prefix}/${label}/desired-runtime`;
  const raw = await readParameter(source.ssm, name);
  if (raw === undefined) {
    log.warn(`label ${label} has no ${name}; the L2 checks skip it`, { label });
    return undefined;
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
  const keys = new Map<string, Promise<string | undefined>>();
  const resolved = new Map<string, AztecNodeEndpoint>();
  for (const [label, endpoint] of endpoints) {
    const ref = endpoint.apiKey;
    if (ref === undefined) {
      resolved.set(label, { url: endpoint.url });
      continue;
    }
    const id = `${ref.name}@${ref.version}`;
    if (!keys.has(id)) {
      keys.set(id, readApiKey(secrets, ref));
    }
    try {
      resolved.set(label, { url: endpoint.url, apiKey: await keys.get(id) });
    } catch (error) {
      failures.push(labelFailure(label, error));
    }
  }
  return resolved;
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
  const rollups = new Map<ObserverNode, Promise<number>>();
  for (const node of new Set(nodes.values())) {
    rollups.set(
      node,
      node.getNodeInfo().then(info => info.rollupVersion),
    );
  }
  for (const deployment of deployments) {
    const node = nodes.get(deployment.label);
    if (node === undefined) {
      continue;
    }
    try {
      const rollupVersion = await rollups.get(node);
      if (String(rollupVersion) !== deployment.rollupVersion) {
        throw new Error(
          `node serves rollup ${rollupVersion}; the entry is bound to rollup ${deployment.rollupVersion}`,
        );
      }
    } catch (error) {
      nodes.delete(deployment.label);
      failures.push(labelFailure(deployment.label, error));
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
