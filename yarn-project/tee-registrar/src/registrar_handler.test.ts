import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const admitInstance = jest.fn<() => Promise<void>>();
const registerTeeInstance = jest.fn<() => Promise<{ ethAddress: string }>>();
const asgSend = jest.fn<(cmd: { input: unknown }) => Promise<unknown>>();

function lifecycleResults(): string[] {
  return asgSend.mock.calls
    .map(([cmd]) => (cmd.input as { LifecycleActionResult?: string }).LifecycleActionResult)
    .filter((result): result is string => result !== undefined);
}

jest.unstable_mockModule('@oxide/deploy-lib/cloudmap.js', () => ({ admitInstance }));
jest.unstable_mockModule('@oxide/deploy-lib/register_instance.js', () => ({ registerTeeInstance }));
jest.unstable_mockModule('@oxide/deploy-lib/host_probe.js', () => ({
  resolveInstancePrivateIp: () => Promise.resolve('10.0.0.7'),
  waitForEnclave: () => Promise.resolve(),
}));
jest.unstable_mockModule('@oxide/deploy-lib/deployment_env.js', () => ({
  hydrateProcessEnvFor: () => Promise.resolve(),
  requireDeploymentEnv: (name: string) => name,
}));
jest.unstable_mockModule('@oxide/deploy-lib/fleet_balances.js', () => ({
  publishFleetBalanceMetrics: () => Promise.resolve(),
}));
jest.unstable_mockModule('@oxide/deploy-lib/l1_lock.js', () => ({
  L1Lock: class {},
  l1LockTable: () => 'lock-table',
}));
jest.unstable_mockModule('@oxide/deploy-lib/state.js', () => ({
  VersionState: { forDeploymentEnv: () => ({ registrarKey: () => Promise.resolve('0x01') }) },
}));
jest.unstable_mockModule('@aws-sdk/client-auto-scaling', () => ({
  AutoScalingClient: class {
    send = asgSend;
  },
  CompleteLifecycleActionCommand: class {
    constructor(readonly input: unknown) {}
  },
  RecordLifecycleActionHeartbeatCommand: class {
    constructor(readonly input: unknown) {}
  },
}));
jest.unstable_mockModule('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: class {} }));
jest.unstable_mockModule('@aws-sdk/client-ec2', () => ({ EC2Client: class {} }));
jest.unstable_mockModule('@aws-sdk/client-servicediscovery', () => ({ ServiceDiscoveryClient: class {} }));

const { handler } = await import('./registrar_handler.js');

const EVENT = {
  detail: {
    EC2InstanceId: 'i-0123',
    AutoScalingGroupName: 'oxide-tee-test-v1',
    LifecycleHookName: 'oxide-registrar',
    LifecycleTransition: 'autoscaling:EC2_INSTANCE_LAUNCHING',
  },
};

describe('registrar handler', () => {
  beforeEach(() => {
    process.env.OXIDE_DEPLOYMENT_ENV = 'test';
    process.env.OXIDE_VERSION = 'v1';
    process.env.OXIDE_CLOUDMAP_SERVICE_ID = 'srv-test';
    admitInstance.mockReset();
    registerTeeInstance.mockReset();
    asgSend.mockReset();
    asgSend.mockResolvedValue({});
  });

  it('admits the enclave and continues the hook only after registration resolves', async () => {
    registerTeeInstance.mockResolvedValue({ ethAddress: '0xE95E' });
    admitInstance.mockResolvedValue();

    await handler(EVENT);

    expect(registerTeeInstance).toHaveBeenCalledTimes(1);
    expect(admitInstance).toHaveBeenCalledTimes(1);
    expect(admitInstance.mock.calls[0]).toEqual(
      expect.arrayContaining([
        expect.anything(),
        'srv-test',
        'i-0123',
        { ip: '10.0.0.7', port: 8080, teeAddress: '0xE95E' },
      ]),
    );
    expect(registerTeeInstance.mock.invocationCallOrder[0]).toBeLessThan(admitInstance.mock.invocationCallOrder[0]);
    expect(lifecycleResults()).toEqual(['CONTINUE']);
  });

  it('neither admits nor continues the hook when registration rejects', async () => {
    registerTeeInstance.mockRejectedValue(
      new Error('approved_signers slot did not read 1; refusing to admit the enclave.'),
    );

    await expect(handler(EVENT)).rejects.toThrow(/refusing to admit/);

    expect(admitInstance).not.toHaveBeenCalled();
    expect(lifecycleResults()).toEqual([]);
  });
});
