// Minimal client-side reader for the env-registry `dev.json` document.
// Mirrors the schema at yarn-project/scripts/src/generated/env-registry.schema.json,
// but only the fields this shell renders.

export type Deployment = {
  tag: string;
  gitSha: string;
  timestamp: string;
  portal: string;
};

export type EnvRegistry = {
  schemaVersion: '1';
  current: string;
  deployments: Record<string, Deployment>;
};

const DEFAULT_URL = '/dev.json';

export function envRegistryUrl(): string {
  return import.meta.env.VITE_ENV_REGISTRY_URL ?? DEFAULT_URL;
}

export async function fetchEnvRegistry(url: string = envRegistryUrl()): Promise<EnvRegistry> {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`env-registry fetch failed: ${res.status} ${res.statusText}`);
  }
  const body = (await res.json()) as EnvRegistry;
  if (body.schemaVersion !== '1') {
    throw new Error(`env-registry: unsupported schemaVersion ${body.schemaVersion}`);
  }
  const deployment = body.deployments[body.current];
  if (!deployment) {
    throw new Error(`env-registry: missing deployment for current tag ${body.current}`);
  }
  return body;
}

export function currentDeployment(registry: EnvRegistry): Deployment {
  return registry.deployments[registry.current]!;
}
