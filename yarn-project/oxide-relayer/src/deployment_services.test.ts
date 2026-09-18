import { describe, expect, it, jest } from '@jest/globals';

import type { ResolvedManifestDeployment } from './config/deployment_env_manifest.js';
import { type DeploymentService, DeploymentServices } from './deployment_services.js';

const deployment = { label: 'new' } as ResolvedManifestDeployment;
const service = () => ({ stop: jest.fn<() => Promise<void>>().mockResolvedValue(undefined) });

describe('DeploymentServices', () => {
  it('keeps the previous services active until replacements start, then stops them', async () => {
    const oldProofs = service();
    const oldFunding = service();
    const newProofs = service();
    const newFunding = service();
    const start = jest
      .fn<(d: ResolvedManifestDeployment) => Promise<DeploymentService[]>>()
      .mockResolvedValueOnce([oldProofs, oldFunding])
      .mockImplementationOnce(() => {
        expect(oldProofs.stop).not.toHaveBeenCalled();
        expect(oldFunding.stop).not.toHaveBeenCalled();
        return Promise.resolve([newProofs, newFunding]);
      });
    const services = new DeploymentServices(start);
    await services.replace(deployment);
    await services.replace(deployment);
    expect(oldProofs.stop).toHaveBeenCalledTimes(1);
    expect(oldFunding.stop).toHaveBeenCalledTimes(1);
    expect(newProofs.stop).not.toHaveBeenCalled();
    await services.stop();
    expect(newProofs.stop).toHaveBeenCalledTimes(1);
    expect(newFunding.stop).toHaveBeenCalledTimes(1);
  });

  it('preserves the previous services if replacement startup fails, then allows retry', async () => {
    const oldService = service();
    const newService = service();
    const start = jest
      .fn<(d: ResolvedManifestDeployment) => Promise<DeploymentService[]>>()
      .mockResolvedValueOnce([oldService])
      .mockRejectedValueOnce(new Error('cannot connect'))
      .mockResolvedValueOnce([newService]);
    const services = new DeploymentServices(start);
    await services.replace(deployment);
    await expect(services.replace(deployment)).rejects.toThrow('cannot connect');
    expect(oldService.stop).not.toHaveBeenCalled();
    await services.replace(deployment);
    expect(oldService.stop).toHaveBeenCalledTimes(1);
    await services.stop();
    expect(newService.stop).toHaveBeenCalledTimes(1);
  });
});
