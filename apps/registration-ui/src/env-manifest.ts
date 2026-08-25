export type Deployment = {
  schemaVersion: "4";
  releaseId: string;
  gitSha: string;
  deployedAt: string;
  l1Contracts: { portal: string };
};

export type EnvironmentManifest = {
  schemaVersion: "4";
  current: Record<string, string>;
};

export type EnvManifest = {
  environment: EnvironmentManifest;
  releaseId: string;
  deploymentId: string;
  deployment: Deployment;
};

const DEFAULT_URL = "/environments/dev/environment.json";

export function envManifestUrl(): string {
  return import.meta.env.VITE_ENV_MANIFEST_URL ?? DEFAULT_URL;
}

function configuredReleaseId(): string | undefined {
  const selected = import.meta.env.VITE_OXIDE_RELEASE_ID as string | undefined;
  return (
    selected && (selected.startsWith("oxide-") ? selected : `oxide-${selected}`)
  );
}

function selectRelease(
  environment: EnvironmentManifest,
  configured?: string,
): string {
  if (configured) {
    if (!environment.current[configured]) {
      throw new Error(
        `env-manifest: configured release ${configured} has no current deployment`,
      );
    }
    return configured;
  }
  const releases = Object.keys(environment.current);
  if (releases.length !== 1) {
    throw new Error(
      `env-manifest: VITE_OXIDE_RELEASE_ID is required when ${releases.length} releases are current ` +
        `(${releases.join(", ") || "none"})`,
    );
  }
  return releases[0];
}

export async function fetchEnvManifest(
  url: string = envManifestUrl(),
  releaseId: string | undefined = configuredReleaseId(),
): Promise<EnvManifest> {
  const environmentResponse = await fetch(url, { cache: "no-store" });
  if (!environmentResponse.ok) {
    throw new Error(
      `env-manifest fetch failed: ${environmentResponse.status} ${environmentResponse.statusText}`,
    );
  }
  const environment = (await environmentResponse.json()) as EnvironmentManifest;
  if (environment.schemaVersion !== "4") {
    throw new Error(
      `env-manifest: unsupported schemaVersion ${environment.schemaVersion}`,
    );
  }
  const selectedRelease = selectRelease(environment, releaseId);
  const deploymentId = environment.current[selectedRelease];
  const environmentUrl = new URL(url, window.location.href);
  const deploymentUrl = new URL(
    `deployments/${deploymentId}.json`,
    environmentUrl,
  );
  const deploymentResponse = await fetch(deploymentUrl, {
    cache: "force-cache",
  });
  if (!deploymentResponse.ok) {
    throw new Error(
      `deployment manifest fetch failed: ${deploymentResponse.status} ${deploymentResponse.statusText}`,
    );
  }
  const deployment = (await deploymentResponse.json()) as Deployment;
  if (
    deployment.schemaVersion !== "4" ||
    deployment.releaseId !== selectedRelease
  ) {
    throw new Error(
      `deployment manifest ${deploymentId} does not describe ${selectedRelease}`,
    );
  }
  return { environment, releaseId: selectedRelease, deploymentId, deployment };
}

export function currentDeployment(manifest: EnvManifest): Deployment {
  return manifest.deployment;
}
