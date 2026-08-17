// Minimal client-side reader for the env-manifest `dev.json` document.
// Mirrors the schema at yarn-project/scripts/src/generated/env-manifest.schema.json,
// but only the fields this shell renders.

export type Deployment = {
  tag: string;
  gitSha: string;
  timestamp: string;
  portal: string;
};

export type EnvManifest = {
  schemaVersion: '1';
  current: string;
  deployments: Record<string, Deployment>;
};

const DEFAULT_URL = '/dev.json';

export function envManifestUrl(): string {
  return import.meta.env.VITE_ENV_MANIFEST_URL ?? DEFAULT_URL;
}

export async function fetchEnvManifest(url: string = envManifestUrl()): Promise<EnvManifest> {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`env-manifest fetch failed: ${res.status} ${res.statusText}`);
  }
  const body = (await res.json()) as EnvManifest;
  if (body.schemaVersion !== '1') {
    throw new Error(`env-manifest: unsupported schemaVersion ${body.schemaVersion}`);
  }
  const deployment = body.deployments[body.current];
  if (!deployment) {
    throw new Error(`env-manifest: missing deployment for current tag ${body.current}`);
  }
  return body;
}

export function currentDeployment(manifest: EnvManifest): Deployment {
  return manifest.deployments[manifest.current]!;
}
