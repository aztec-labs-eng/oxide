export type Deployment = {
  schemaVersion: "5";
  versionId: string;
  gitSha: string;
  deployedAt: string;
  l1Contracts: { portal: string };
};

export type EnvironmentManifest = {
  schemaVersion: "5";
  environmentId: string;
  tier: "development" | "testnet" | "production";
  current: Record<string, string>;
};

export type Release = {
  schemaVersion: "5";
  versionId: string;
  network: "mainnet" | "testnet";
};

export type EnvManifest = {
  environment: EnvironmentManifest;
  versionId: string;
  deploymentId: string;
  release: Release;
  deployment: Deployment;
};

const DEFAULT_URL = "/dev.json";

export function envManifestUrl(): string {
  return import.meta.env.VITE_ENV_MANIFEST_URL ?? DEFAULT_URL;
}

function configuredVersionId(): string | undefined {
  return import.meta.env.VITE_OXIDE_VERSION_ID;
}

function selectVersion(
  environment: EnvironmentManifest,
  configured?: string,
): string {
  if (!environment.current || typeof environment.current !== "object") {
    throw new Error("env-manifest: current must be an object");
  }
  if (configured) {
    if (!environment.current[configured]) {
      throw new Error(
        `env-manifest: configured release ${configured} has no current deployment`,
      );
    }
    return configured;
  }
  const versions = Object.keys(environment.current);
  if (versions.length !== 1) {
    throw new Error(
      `env-manifest: VITE_OXIDE_VERSION_ID is required when ${versions.length} versions are current ` +
        `(${versions.join(", ") || "none"})`,
    );
  }
  return versions[0];
}

function releaseNetwork(tier: unknown): Release["network"] {
  if (tier === "production") return "mainnet";
  if (tier === "development" || tier === "testnet") return "testnet";
  throw new Error(
    `env-manifest: tier must be development, testnet, or production, got ${String(tier)}`,
  );
}

export async function fetchEnvManifest(
  url: string = envManifestUrl(),
  versionId: string | undefined = configuredVersionId(),
): Promise<EnvManifest> {
  const environmentResponse = await fetch(url, { cache: "no-store" });
  if (!environmentResponse.ok) {
    throw new Error(
      `env-manifest fetch failed: ${environmentResponse.status} ${environmentResponse.statusText}`,
    );
  }
  const environment = (await environmentResponse.json()) as EnvironmentManifest;
  if (environment.schemaVersion !== "5") {
    throw new Error(
      `env-manifest: unsupported schemaVersion ${environment.schemaVersion}`,
    );
  }
  if (!environment.environmentId) {
    throw new Error("env-manifest: environmentId is required");
  }
  const selectedVersion = selectVersion(environment, versionId);
  if (!/^v[1-9][0-9]*$/.test(selectedVersion)) {
    throw new Error(
      `env-manifest: version ID must be vN, got ${selectedVersion}`,
    );
  }
  const deploymentId = environment.current[selectedVersion];
  const environmentUrl = new URL(url, window.location.href);
  const network = releaseNetwork(environment.tier);
  const releaseUrl = new URL(
    `releases/${network}/${selectedVersion}.json`,
    environmentUrl,
  );
  const releaseResponse = await fetch(releaseUrl, { cache: "force-cache" });
  if (!releaseResponse.ok) {
    throw new Error(
      `release manifest fetch failed: ${releaseResponse.status} ${releaseResponse.statusText}`,
    );
  }
  const release = (await releaseResponse.json()) as Release;
  if (
    release.schemaVersion !== "5" ||
    release.versionId !== selectedVersion ||
    release.network !== network
  ) {
    throw new Error(
      `release manifest does not describe ${network}/${selectedVersion}`,
    );
  }
  const deploymentUrl = new URL(
    `deployments/${environment.environmentId}/${deploymentId}.json`,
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
    deployment.schemaVersion !== "5" ||
    deployment.versionId !== selectedVersion
  ) {
    throw new Error(
      `deployment manifest ${deploymentId} does not describe ${selectedVersion}`,
    );
  }
  return {
    environment,
    versionId: selectedVersion,
    deploymentId,
    release,
    deployment,
  };
}

export function currentDeployment(manifest: EnvManifest): Deployment {
  return manifest.deployment;
}
