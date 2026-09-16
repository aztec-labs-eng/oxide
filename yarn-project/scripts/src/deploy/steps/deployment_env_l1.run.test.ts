import { describe, expect, it, jest } from '@jest/globals';

const NAME_REGISTRY = '0x4444444444444444444444444444444444444444';
const CONTROLLER = '0x3333333333333333333333333333333333333333';
const METADATA = '0x2222222222222222222222222222222222222222';
const RESOLVER = '0x1111111111111111111111111111111111111111';

/** Every contract the step can deploy, as a counter the assertion reads. */
const deployed: string[] = [];
const deploy = (name: string, address: string) =>
  jest.fn(() => {
    deployed.push(name);
    return Promise.resolve(address);
  });

const l1 = {
  CANONICAL_ENTRY_POINT_V08: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
  deployResolverVerifierAndZkTranscriptLib: jest.fn(() => {
    deployed.push('resolverVerifier');
    return Promise.resolve({ verifier: RESOLVER, zkTranscriptLib: RESOLVER });
  }),
  deployOxideAccountFactory: deploy('accountFactory', RESOLVER),
  deployNameRegistry: deploy('nameRegistry', NAME_REGISTRY),
  deploySIPAFactory: deploy('sipaFactory', RESOLVER),
  deployAccountMetadataRegistry: deploy('accountMetadataRegistry', METADATA),
  deploySIPAResolver: deploy('sipaResolver', RESOLVER),
  deployNamePortal: deploy('namePortal', RESOLVER),
  deployRegistrationController: deploy('registrationController', CONTROLLER),
  deployOxidePaymaster: deploy('paymaster', RESOLVER),
  updateAccountMetadataRegistry: deploy('updateAccountMetadataRegistry', METADATA),
  updateResolver: deploy('updateResolver', RESOLVER),
  updateRegistrationController: deploy('updateRegistrationController', CONTROLLER),
  readResolver: jest.fn(() => Promise.resolve(RESOLVER)),
  readAccountMetadataRegistry: jest.fn(() => Promise.resolve(METADATA)),
  readRegistrationController: jest.fn(() => Promise.resolve(CONTROLLER)),
};
jest.unstable_mockModule('@oxide/l1-contracts', () => l1);

const state = {
  getContracts: () =>
    Promise.resolve({
      nameRegistry: NAME_REGISTRY,
      namePortal: RESOLVER,
      accountMetadataRegistry: METADATA,
      accountFactory: RESOLVER,
      registrationController: CONTROLLER,
    }),
  hasContracts: () => Promise.resolve(true),
  chainId: () => Promise.resolve('11155111'),
  l1RpcUrl: () => Promise.resolve('https://rpc.invalid'),
  deployerKey: () => Promise.resolve(`0x${'11'.repeat(32)}`),
  domainOwnerKey: () => Promise.resolve(`0x${'22'.repeat(32)}`),
  aztecRegistry: () => Promise.resolve(RESOLVER),
  token: () => Promise.resolve(RESOLVER),
  writeContracts: jest.fn(() => Promise.resolve()),
};
jest.unstable_mockModule('@oxide/deploy-lib/deployment_env_state.js', () => ({
  DeploymentEnvState: { forDeploymentEnv: () => state },
  ccipGatewayUrl: (url: string) => url,
}));
jest.unstable_mockModule('@oxide/deploy-lib/l1_fees.js', () => ({ withL1PriorityFee: (c: unknown) => c }));
jest.unstable_mockModule('@aztec/ethereum/chain', () => ({ createEthereumChain: () => ({ chainInfo: {} }) }));
jest.unstable_mockModule('viem/accounts', () => ({ privateKeyToAccount: () => ({ address: RESOLVER }) }));
jest.unstable_mockModule('viem', () => ({
  createPublicClient: () => ({
    getBalance: () => Promise.resolve(1n),
    getCode: () => Promise.resolve('0x60006000'),
  }),
  createWalletClient: () => ({}),
  http: () => ({}),
  encodeAbiParameters: () => '0x',
}));

const { run } = await import('./deployment_env_l1.js');

describe('run', () => {
  // The refusal must land before the first broadcast. After it, the contracts of the run sit on chain with nothing
  // recording them, because the step writes its record last, and the next run deploys them again.
  it('refuses a preserved registry without the retirement decision and deploys nothing', async () => {
    process.argv = ['node', 'deployment_env_l1.js', '--deployment-env', 'dev', '--preserve-legacy-settlement'];
    await expect(run()).rejects.toThrow(/--retire-legacy-registrations/);
    expect(deployed).toEqual([]);
    expect(state.writeContracts).not.toHaveBeenCalled();
    // The decision read the live registry, so the refusal is the plan's and not a flag check standing in for it.
    expect(l1.readRegistrationController).toHaveBeenCalled();
  });
});
