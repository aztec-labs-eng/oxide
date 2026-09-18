import { EthAddress } from '@aztec/aztec.js/addresses';

import { VersionState } from '@oxide/deploy-lib/state.js';

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { privateKeyToAccount } from 'viem/accounts';

const ethereumClient = await import('@aztec/ethereum/client');
const contracts = await import('@oxide/l1-contracts/oxide_portal.js');
const childProcess = await import('node:child_process');
const versionInfra = await import('../../fleet/version_infra.js');
const pcr0 = 'a'.repeat(96);
const key = `0x${'1'.repeat(64)}` as const;
const signer = privateKeyToAccount(key).address;
const ambientPortal = '0x2222222222222222222222222222222222222222';
const approved = jest.fn<() => Promise<boolean>>();
const owner = jest.fn<() => Promise<EthAddress>>();
const chain = jest.fn<() => Promise<number>>();
const staged = {
  pcr0,
  eifSha256: 'b'.repeat(64),
  eifS3Key: 'versions/v9/old/oxide-tee.eif',
  bundleS3Key: 'boot.tar.gz',
  tag: 'test',
  proxyImage: `proxy@sha256:${'c'.repeat(64)}`,
  routerImage: `router@sha256:${'d'.repeat(64)}`,
  registrarImage: `registrar@sha256:${'e'.repeat(64)}`,
};
const outputs = {
  enclaveUrl: 'https://v9.test/rpc',
  fleet: {
    ...staged,
    asgName: 'old-asg',
    launchTemplateId: 'old-lt',
    albArn: 'old-alb',
    albDns: 'old-alb-dns',
    targetGroupArn: 'old-target-group',
    cloudMapServiceId: 'old-cloud-map',
    routerServiceName: 'old-router',
    registrarLambdaName: 'old-registrar',
    eventRuleName: 'old-event-rule',
  },
};
const apply = jest.fn<typeof versionInfra.applyVersionInfra>().mockReturnValue(outputs);
const setPcr0 = jest.fn<VersionState['setPcr0']>().mockResolvedValue(undefined);
const setEnclaveUrl = jest.fn<VersionState['setEnclaveUrl']>().mockResolvedValue(undefined);
const setFleet = jest.fn<VersionState['setFleet']>().mockResolvedValue(undefined);
const portalAddress = jest.fn();

jest.unstable_mockModule('@aztec/ethereum/client', () => ({
  ...ethereumClient,
  getPublicClient: () => ({ getChainId: chain }),
}));
jest.unstable_mockModule('@oxide/l1-contracts/oxide_portal.js', () => ({
  ...contracts,
  OxidePortalContract: class {
    constructor(_client: unknown, address: string) {
      expect(address).toBe(signer);
      portalAddress(address);
    }
    isPcr0Approved = approved;
    getOwner = owner;
  },
}));
jest.unstable_mockModule('node:child_process', () => ({
  ...childProcess,
  spawnSync: () => ({ status: 0, stdout: Buffer.from(JSON.stringify(staged)) }),
}));
jest.unstable_mockModule('../../fleet/version_infra.js', () => ({
  ...versionInfra,
  resolveVersionInfraTarget: () =>
    Promise.resolve({ deploymentEnv: 'dev', version: 'v9', region: 'us-east-1', accountId: 'account' }),
  applyVersionInfra: apply,
}));
const { run } = await import('./enclave_fleet.js');
const savedArtifact = process.env.OXIDE_FLEET_ENCLAVE_ARTIFACT;
const savedPortal = process.env.PORTAL_ADDRESS;
const savedKey = process.env.L1_PRIVATE_KEY;

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(VersionState, 'forDeploymentEnv').mockReturnValue({
    getFleet: () => Promise.resolve(versionInfra.fleetRecord(outputs.fleet, 'old')),
    getPcr0: () => Promise.resolve(pcr0),
    getPortal: () => Promise.resolve(signer),
    getL2Token: () => Promise.resolve('0x02'),
    getAztecDeployment: () => Promise.resolve({ rollupVersion: '2' }),
    chainId: () => Promise.resolve('1'),
    l1RpcUrl: () => Promise.resolve('http://fixture.test'),
    deployerKey: () => Promise.resolve(key),
    ecrProxyUri: () => Promise.resolve('proxy'),
    ecrRouterUri: () => Promise.resolve('router'),
    ecrRegistrarUri: () => Promise.resolve('registrar'),
    fleetEifBucket: () => Promise.resolve('bucket'),
    setPcr0,
    setEnclaveUrl,
    setFleet,
  } as unknown as VersionState);
  process.env.OXIDE_FLEET_ENCLAVE_ARTIFACT = '{}';
  process.env.PORTAL_ADDRESS = ambientPortal;
  delete process.env.L1_PRIVATE_KEY;
  chain.mockResolvedValue(1);
  approved.mockResolvedValue(true);
  owner.mockResolvedValue(EthAddress.fromString('0x0000000000000000000000000000000000000000'));
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  if (savedArtifact === undefined) {
    delete process.env.OXIDE_FLEET_ENCLAVE_ARTIFACT;
  } else {
    process.env.OXIDE_FLEET_ENCLAVE_ARTIFACT = savedArtifact;
  }
  if (savedKey === undefined) {
    delete process.env.L1_PRIVATE_KEY;
  } else {
    process.env.L1_PRIVATE_KEY = savedKey;
  }
  if (savedPortal === undefined) {
    delete process.env.PORTAL_ADDRESS;
  } else {
    process.env.PORTAL_ADDRESS = savedPortal;
  }
});

describe('the staged artifact approval gate', () => {
  test.each([
    { supplied: true, isApproved: true, ownsPortal: false, reachesApply: true },
    { supplied: true, isApproved: false, ownsPortal: true, reachesApply: false },
    { supplied: false, isApproved: false, ownsPortal: false, reachesApply: false },
    { supplied: false, isApproved: false, ownsPortal: true, reachesApply: true },
  ])('$supplied supplied, $isApproved approved, $ownsPortal owner', async scenario => {
    process.env.OXIDE_FLEET_ENCLAVE_ARTIFACT = scenario.supplied ? '{}' : '';
    approved.mockResolvedValue(scenario.isApproved);
    owner.mockResolvedValue(
      EthAddress.fromString(scenario.ownsPortal ? signer : '0x0000000000000000000000000000000000000000'),
    );
    const result = run({ deploymentEnv: 'dev', version: 'v9', force: true });
    if (scenario.reachesApply) {
      await expect(result).resolves.toBeUndefined();
      expect(setPcr0).toHaveBeenCalledWith(pcr0);
      expect(setEnclaveUrl).toHaveBeenCalledWith(outputs.enclaveUrl);
      expect(setFleet).toHaveBeenCalledWith(versionInfra.fleetRecord(outputs.fleet, staged.tag));
    } else {
      await expect(result).rejects.toThrow(
        scenario.supplied ? 'not approved on the recorded portal' : 'not the portal owner',
      );
      expect(setFleet).not.toHaveBeenCalled();
    }
    expect(approved).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(scenario.reachesApply ? 1 : 0);
  });

  test('a legacy row completes the fleet apply and all record writes with the same EIF and PCR0', async () => {
    await run({ deploymentEnv: 'dev', version: 'v9', force: true });
    expect(apply).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        version: 'v9',
        eifS3Key: staged.eifS3Key,
        eifSha256: staged.eifSha256,
        proxyImage: staged.proxyImage,
        routerImage: staged.routerImage,
        registrarImage: staged.registrarImage,
      }),
      expect.objectContaining({ liveElsewhere: true }),
    );
    expect(setPcr0).toHaveBeenCalledWith(pcr0);
    expect(setEnclaveUrl).toHaveBeenCalledWith(outputs.enclaveUrl);
    expect(setFleet).toHaveBeenCalledWith(
      expect.objectContaining({ asgName: 'old-asg', eifS3Key: staged.eifS3Key, eifSha256: staged.eifSha256 }),
    );
    expect(portalAddress).toHaveBeenCalledWith(signer);
    expect(process.env.PORTAL_ADDRESS).toBe(ambientPortal);
  });

  test('a wrong RPC chain stops before the PCR0 check and the fleet apply', async () => {
    chain.mockResolvedValue(2);
    await expect(run({ deploymentEnv: 'dev', version: 'v9', force: true })).rejects.toThrow(
      'on chain 2, but dev expects 1',
    );
    expect(approved).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(setFleet).not.toHaveBeenCalled();
  });
});
