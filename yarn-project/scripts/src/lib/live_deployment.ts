import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Address, PublicClient } from 'viem';

import { type EnsRecord, readEnsResolver } from '../deploy/desired/ens.js';
import { type DesiredEnvironment, readDesiredEnvironment } from '../deploy/desired/spec.js';
import { type Deployment, type DeploymentEnvManifest, validateManifest } from './deployment_env_manifest.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

/** The environment contracts every entry of one generation carries. */
const ENVIRONMENT_FIELDS = [
  'nameRegistry',
  'accountMetadataRegistry',
  'accountFactory',
  'resolverProofVerifier',
  'entryPoint',
  'sipaFactory',
  'sipaResolver',
  'registrationController',
  'namePortal',
  'paymaster',
  'zkTranscriptLib',
] as const satisfies readonly (keyof Deployment)[];

/** The deployment spec and the manifest document it publishes, fetched from the public URL the spec names. */
export async function readPublishedManifest(
  env: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ spec: DesiredEnvironment; doc: DeploymentEnvManifest }> {
  const file = path.join(REPO_ROOT, 'deployments', `${env}.json`);
  const { spec } = readDesiredEnvironment(file);
  const response = await fetchFn(spec.manifest.publicUrl);
  if (!response.ok) {
    throw new Error(`${spec.manifest.publicUrl} returned HTTP ${response.status}.`);
  }
  const doc = (await response.json()) as DeploymentEnvManifest;
  validateManifest(doc);
  return { spec, doc };
}

export function byLabel(doc: DeploymentEnvManifest, label: string): Deployment {
  const entry = doc.deployments.find(d => d.label === label);
  if (!entry) {
    throw new Error(`The manifest has no entry for label ${label}.`);
  }
  return entry;
}

function newest(entries: Deployment[]): Deployment {
  return entries.reduce((a, b) => (b.deployedAt > a.deployedAt ? b : a));
}

/**
 * The entry for the generation in service: the newest entry whose `sipaResolver` is the module the ENS record names.
 * The deploy moves the ENS record at cutover, after it publishes the manifest, so a record with no entry means the
 * manifest has not caught up with the chain.
 */
export async function selectLive(
  doc: DeploymentEnvManifest,
  client: PublicClient,
  ens: EnsRecord,
): Promise<Deployment> {
  const module = (await readEnsResolver(client, ens)).toLowerCase();
  const matches = doc.deployments.filter(d => d.sipaResolver.toLowerCase() === module);
  if (matches.length === 0) {
    const last = doc.deployments.length ? newest(doc.deployments) : undefined;
    throw new Error(
      `The manifest has no entry for the module ENS names for ${ens.domain} (${module})` +
        (last ? `; newest entry: ${last.label}, sipaResolver ${last.sipaResolver}` : '') +
        '. Wait for the manifest publish, or check it.',
    );
  }
  for (const field of ENVIRONMENT_FIELDS) {
    const values = new Set(matches.map(d => String(d[field] ?? '').toLowerCase()));
    if (values.size > 1) {
      throw new Error(
        `The entries that name ${module} disagree on ${field} (${matches.map(d => d.label).join(', ')}). ` +
          'Pass --label to choose one.',
      );
    }
  }
  return newest(matches);
}

/**
 * The manifest entry an ops script acts on: the one `label` names, or else the entry the ENS record on chain selects.
 * An environment whose spec names no ENS record needs a label.
 */
export async function liveDeployment(env: string, client: PublicClient, label?: string): Promise<Deployment> {
  const { spec, doc } = await readPublishedManifest(env);
  if (label) {
    return byLabel(doc, label);
  }
  const { ensDomain, ensRegistry, ensVersion } = spec.manifest;
  if (!ensDomain || !ensRegistry || !ensVersion) {
    throw new Error(
      `deployments/${env}.json names no ENS record, so the live entry cannot be read from chain. Pass --label.`,
    );
  }
  return selectLive(doc, client, { domain: ensDomain, registry: ensRegistry as Address, version: ensVersion });
}
