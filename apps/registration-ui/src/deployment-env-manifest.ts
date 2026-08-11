// Minimal client-side reader for the deployment-env-manifest `dev.json` document.
// Mirrors the schema at yarn-project/scripts/src/generated/deployment-env-manifest.schema.json,
// but only the fields this shell renders.

export type Deployment = {
  tag: string;
  gitSha: string;
  timestamp: string;
  portal: string;
};

export type DeploymentEnvManifest = {
  schemaVersion: '1';
  current: string;
  deployments: Record<string, Deployment>;
};

const DEFAULT_URL = '/dev.json';

export function deploymentEnvManifestUrl(): string {
  return import.meta.env.VITE_DEPLOYMENT_ENV_MANIFEST_URL ?? DEFAULT_URL;
}

export async function fetchDeploymentEnvManifest(url: string = deploymentEnvManifestUrl()): Promise<DeploymentEnvManifest> {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`deployment-env-manifest fetch failed: ${res.status} ${res.statusText}`);
  }
  const body = (await res.json()) as DeploymentEnvManifest;
  if (body.schemaVersion !== '1') {
    throw new Error(`deployment-env-manifest: unsupported schemaVersion ${body.schemaVersion}`);
  }
  const deployment = body.deployments[body.current];
  if (!deployment) {
    throw new Error(`deployment-env-manifest: missing deployment for current tag ${body.current}`);
  }
  return body;
}

export function currentDeployment(manifest: DeploymentEnvManifest): Deployment {
  return manifest.deployments[manifest.current]!;
}
