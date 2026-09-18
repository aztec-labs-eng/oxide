import type { ResolvedManifestDeployment } from './config/deployment_env_manifest.js';

export interface DeploymentService {
  stop(): Promise<void>;
}

/** Keep the previous services until all replacement services have started. */
export class DeploymentServices {
  private services: DeploymentService[] = [];
  private readonly retired = new Set<DeploymentService>();

  constructor(private readonly start: (deployment: ResolvedManifestDeployment) => Promise<DeploymentService[]>) {}

  async replace(deployment: ResolvedManifestDeployment): Promise<void> {
    const next = await this.start(deployment);
    for (const service of this.services) {
      this.retired.add(service);
    }
    this.services = next;
    await this.stopRetired();
  }

  async stop(): Promise<void> {
    for (const service of this.services) {
      this.retired.add(service);
    }
    this.services = [];
    await this.stopRetired();
  }

  private async stopRetired(): Promise<void> {
    await Promise.all(
      [...this.retired].map(async service => {
        try {
          await service.stop();
          this.retired.delete(service);
        } catch (error) {
          console.error(`Failed to stop a previous deployment service: ${String(error)}`);
        }
      }),
    );
  }
}
