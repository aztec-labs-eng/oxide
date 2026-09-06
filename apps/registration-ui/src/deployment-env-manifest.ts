export type Deployment = {
  portal: string;
  label: string;
  gitSha: string;
  updatedAt: string;
};

export type DeploymentEnvManifest = {
  schemaVersion: '4';
  deployments: Deployment[];
};

const DEFAULT_URL = '/dev.v4.json';
const ENTRY_FIELDS = ['portal', 'label', 'gitSha', 'updatedAt'] as const;

export function deploymentEnvManifestUrl(): string {
  return import.meta.env.VITE_DEPLOYMENT_ENV_MANIFEST_URL ?? DEFAULT_URL;
}

export async function fetchDeploymentEnvManifest(url: string = deploymentEnvManifestUrl()): Promise<DeploymentEnvManifest> {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`deployment-env-manifest fetch failed: ${res.status} ${res.statusText}`);
  }
  return parseDeploymentEnvManifest(await res.json(), url);
}

function parseDeploymentEnvManifest(body: unknown, url: string): DeploymentEnvManifest {
  const doc = body as { schemaVersion?: unknown; deployments?: unknown } | null;
  if (doc?.schemaVersion !== '4') {
    throw new Error(
      `deployment-env-manifest ${url}: unsupported schemaVersion ${JSON.stringify(doc?.schemaVersion)} (want "4")`,
    );
  }
  if (!Array.isArray(doc.deployments) || doc.deployments.length === 0) {
    throw new Error(`deployment-env-manifest ${url}: deployments must be a non-empty array`);
  }
  const deployments = doc.deployments.map((entry, i) => parseDeployment(entry, i, url));
  for (const key of ['portal', 'label'] as const) {
    const seen = new Map<string, number>();
    deployments.forEach((deployment, i) => {
      const value = deployment[key].toLowerCase();
      const first = seen.get(value);
      if (first !== undefined) {
        throw new Error(`deployment-env-manifest ${url}: deployments[${first}] and deployments[${i}] share ${key} ${deployment[key]}`);
      }
      seen.set(value, i);
    });
  }
  return { schemaVersion: '4', deployments };
}

function parseDeployment(entry: unknown, index: number, url: string): Deployment {
  const record = (entry ?? {}) as Record<string, unknown>;
  for (const field of ENTRY_FIELDS) {
    if (typeof record[field] !== 'string') {
      throw new Error(`deployment-env-manifest ${url}: deployments[${index}].${field} must be a string`);
    }
  }
  return {
    portal: record.portal as string,
    label: record.label as string,
    gitSha: record.gitSha as string,
    updatedAt: record.updatedAt as string,
  };
}
