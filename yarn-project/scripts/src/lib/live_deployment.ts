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
): Promise<{ spec: DesiredEnvironment; doc: DeploymentEnvManifest }> {
  const file = path.join(REPO_ROOT, 'deployments', `${env}.json`);
  const { spec } = readDesiredEnvironment(file);
  const response = await fetch(spec.manifest.publicUrl);
  if (!response.ok) {
    throw new Error(`${spec.manifest.publicUrl} returned HTTP ${response.status}.`);
  }
  const doc = (await response.json()) as DeploymentEnvManifest;
  validateManifest(doc);
  return { spec, doc };
}

/** The entry of `label`. A label with a portal per token names the entry of `token`, the environment token. */
export function byLabel(doc: DeploymentEnvManifest, label: string, token: string): Deployment {
  const entries = doc.deployments.filter(d => d.label === label);
  const candidates = preferToken(entries, token);
  if (candidates.length === 1) {
    return candidates[0];
  }
  if (!entries.length) {
    throw new Error(`The manifest has no entry for label ${label}.`);
  }
  throw new Error(
    `Label ${label} has several entries and none for token ${token}: ${entries.map(d => d.token).join(', ')}.`,
  );
}

/** The entries of `token` if there are any, else all of them, so entries whose portals have another token resolve. */
function preferToken(entries: Deployment[], token: string): Deployment[] {
  const matching = entries.filter(d => d.token.toLowerCase() === token.toLowerCase());
  return matching.length ? matching : entries;
}

function newest(entries: Deployment[]): Deployment {
  return entries.reduce((a, b) => (b.deployedAt > a.deployedAt ? b : a));
}

/**
 * The entry for the generation in service: the newest entry whose `sipaResolver` is the module the ENS record names, of
 * `token` when the generation has entries of `token`. The deploy moves the ENS record at cutover, after it publishes
 * the manifest, so a record with no entry means the manifest has not caught up with the chain.
 */
export async function selectLive(
  doc: DeploymentEnvManifest,
  client: PublicClient,
  ens: EnsRecord,
  token: string,
): Promise<Deployment> {
  const module = (await readEnsResolver(client, ens)).toLowerCase();
  const generation = doc.deployments.filter(d => d.sipaResolver.toLowerCase() === module);
  if (generation.length === 0) {
    const last = doc.deployments.length ? newest(doc.deployments) : undefined;
    throw new Error(
      `The manifest has no entry for the module ENS names for ${ens.domain} (${module})` +
        (last ? `; newest entry: ${last.label}, sipaResolver ${last.sipaResolver}` : '') +
        '. Wait for the manifest publish, or check it.',
    );
  }
  for (const field of ENVIRONMENT_FIELDS) {
    const values = new Set(generation.map(d => String(d[field] ?? '').toLowerCase()));
    if (values.size > 1) {
      throw new Error(
        `The entries that name ${module} disagree on ${field} (${generation.map(d => d.label).join(', ')}). ` +
          'Pass --label to choose one.',
      );
    }
  }
  return newest(preferToken(generation, token));
}

/**
 * The manifest entry an ops script acts on: the one `label` names, or else the entry the ENS record on chain selects.
 * An environment whose spec names no ENS record needs a label.
 */
export async function liveDeployment(env: string, client: PublicClient, label?: string): Promise<Deployment> {
  const { spec, doc } = await readPublishedManifest(env);
  if (label) {
    return byLabel(doc, label, spec.l1.token.address);
  }
  const { ensDomain, ensRegistry, ensVersion } = spec.manifest;
  if (!ensDomain || !ensRegistry || !ensVersion) {
    throw new Error(
      `deployments/${env}.json names no ENS record, so the live entry cannot be read from chain. Pass --label.`,
    );
  }
  return selectLive(
    doc,
    client,
    { domain: ensDomain, registry: ensRegistry as Address, version: ensVersion },
    spec.l1.token.address,
  );
}
