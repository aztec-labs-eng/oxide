import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { poseidon2Hash } from '@aztec/foundation/crypto/poseidon';
import type { ContractInstanceWithAddress } from '@aztec/stdlib/contract';
import { PublicKeys } from '@aztec/stdlib/keys';

import { VersionState } from '@oxide/deploy-lib/state.js';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';

import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { fileURLToPath } from 'node:url';

import { type L2InstanceRecord, predictL2Tuple } from './steps/l2_tuple.js';

const ethereumClient = await import('@aztec/ethereum/client');
const portalModule = await import('@oxide/l1-contracts/oxide_portal.js');
const nodeModule = await import('@oxide/oxide-lib/aztec_node_client.js');
const accountModule = await import('./ensure_l2_account.js');
const inputs = {
  deploymentEnv: 'staging',
  version: 'v10',
  chainId: '31337',
  registry: '0x1111111111111111111111111111111111111111',
  rollupVersion: '1',
  portal: '0x2222222222222222222222222222222222222222',
  name: 'Test',
  symbol: 'TEST',
  decimals: 18,
};
const tuple = await predictL2Tuple(inputs);
const actual = (i: L2InstanceRecord): ContractInstanceWithAddress => ({
  address: AztecAddress.fromStringUnsafe(i.address),
  version: 2,
  salt: Fr.fromHexString(i.salt),
  deployer: AztecAddress.fromStringUnsafe(i.deployer),
  publicKeys: PublicKeys.fromString(i.publicKeys),
  originalContractClassId: Fr.fromHexString(i.originalContractClassId),
  currentContractClassId: Fr.fromHexString(i.currentContractClassId),
  initializationHash: Fr.fromHexString(i.initializationHash),
  immutablesHash: Fr.fromHexString(i.immutablesHash),
});
const token = actual(tuple.token.instance);
const broadcaster = actual(tuple.broadcaster.instance);
const values = new Map<string, string>();
const put = jest.fn<VersionState['putVersionParam']>().mockImplementation((k, v) => {
  values.set(k, v);
  return Promise.resolve();
});
const setToken = jest.fn<VersionState['setL2Token']>().mockImplementation(v => {
  values.set('l2-token', v);
  return Promise.resolve();
});
const setBroadcaster = jest.fn<VersionState['setL2SipaBroadcaster']>().mockImplementation(v => {
  values.set('l2-sipa-broadcaster', v);
  return Promise.resolve();
});
const ensure = jest.fn<typeof accountModule.run>();
const chain = jest.fn<() => Promise<number>>().mockResolvedValue(31337);
let initialized = true;
const state = {
  getPortal: () => Promise.resolve(inputs.portal),
  l1RpcUrl: () => Promise.resolve('http://fixture.invalid'),
  chainId: () => Promise.resolve(inputs.chainId),
  aztecNodeUrl: () => Promise.resolve('http://node.invalid'),
  aztecNodeApiKey: () => Promise.resolve(undefined),
  getAztecDeployment: () => Promise.resolve({ registry: inputs.registry, rollupVersion: inputs.rollupVersion }),
  rollupVersionPin: () => Promise.resolve('1'),
  token: () => Promise.resolve(inputs.registry),
  deployerKey: () => Promise.resolve(`0x${'1'.repeat(64)}`),
  getVersionParam: (k: string) => Promise.resolve(values.get(k)),
  putVersionParam: put,
  getL2Token: () => Promise.resolve(values.get('l2-token')),
  getL2SipaBroadcaster: () => Promise.resolve(broadcaster.address.toString()),
  setL2Token: setToken,
  setL2SipaBroadcaster: setBroadcaster,
} as unknown as VersionState;
const portalValue = EthAddress.fromString(inputs.portal).toField();
const portalHash = await poseidon2Hash([portalValue]);
jest.unstable_mockModule('@aztec/ethereum/client', () => ({
  ...ethereumClient,
  getPublicClient: () => ({
    getChainId: chain,
    readContract: ({ functionName }: { functionName: 'name' | 'symbol' | 'decimals' }) =>
      Promise.resolve(inputs[functionName]),
  }),
}));
jest.unstable_mockModule('@oxide/l1-contracts/oxide_portal.js', () => ({
  ...portalModule,
  OxidePortalContract: class {
    constructor(_client: unknown, address: string) {
      expect(address).toBe(inputs.portal);
    }
    getRegistry = () => Promise.resolve(EthAddress.fromString(inputs.registry));
    getRollupVersion = () => Promise.resolve(1n);
    getRollup = () => Promise.resolve(EthAddress.fromString(inputs.registry));
    getUnderlying = () => Promise.resolve(EthAddress.fromString(inputs.registry));
    isInitialized = () => Promise.resolve(initialized);
    getOwner = () => Promise.resolve(EthAddress.ZERO);
    getL2Portal = () => Promise.resolve(initialized ? token.address : AztecAddress.ZERO);
    initialize = () => {
      throw new Error('A completed portal must not be initialized again.');
    };
  },
}));
jest.unstable_mockModule('@oxide/oxide-lib/aztec_node_client.js', () => ({
  ...nodeModule,
  createNodeClient: () => ({
    getNodeInfo: () =>
      Promise.resolve({
        l1ChainId: 31337,
        rollupVersion: 1,
        l1ContractAddresses: {
          registryAddress: EthAddress.fromString(inputs.registry),
          rollupAddress: EthAddress.fromString(inputs.registry),
        },
      }),
    getContract: (address: AztecAddress) => Promise.resolve(address.equals(token.address) ? token : broadcaster),
    getPublicStorageAt: (_b: unknown, _a: unknown, slot: Fr) =>
      Promise.resolve(slot.equals(OxideTokenContract.storage.portal_address.slot) ? portalValue : portalHash),
  }),
}));
jest.unstable_mockModule('./ensure_l2_account.js', () => ({ ...accountModule, run: ensure }));
const { run, pinL2Tuple } = await import('./deploy_l2_token.js');

beforeEach(() => {
  values.clear();
  initialized = true;
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});
const opts = { deploymentEnv: 'staging' as const, version: 'v10', force: false, deps: { versionState: state } };

test('a completed legacy token restores a lost record with no account funding or chain transaction', async () => {
  setToken.mockRejectedValueOnce(new Error('SSM write unavailable'));
  await expect(run(opts)).rejects.toThrow('SSM write unavailable');
  expect(values.get('l2-instantiation')).toBeDefined();
  await run({ ...opts, force: true });
  expect(setToken).toHaveBeenLastCalledWith(token.address.toString());
  expect(setBroadcaster).toHaveBeenLastCalledWith(broadcaster.address.toString());
  expect(ensure).not.toHaveBeenCalled();
  expect(put).toHaveBeenCalledTimes(1);
  expect(put).toHaveBeenCalledWith('l2-instantiation', expect.any(String), false);
});

test('the L2 plan reads completion without a record write', async () => {
  await run({ ...opts, plan: true });
  expect(put).not.toHaveBeenCalled();
  expect(setToken).not.toHaveBeenCalled();
  expect(setBroadcaster).not.toHaveBeenCalled();
  expect(ensure).not.toHaveBeenCalled();
});

test('a split RPC chain is refused before the input pin and account funding', async () => {
  chain.mockResolvedValueOnce(1);
  await expect(run(opts)).rejects.toThrow('do not describe the same deployment');
  expect(put).not.toHaveBeenCalled();
  expect(ensure).not.toHaveBeenCalled();
});

test('the instantiation pin rejects changed inputs', async () => {
  await pinL2Tuple(state, tuple);
  await expect(pinL2Tuple(state, { ...tuple, inputs: { ...tuple.inputs, name: 'changed' } })).rejects.toThrow(
    'changed under an existing version',
  );
  expect(put).toHaveBeenCalledTimes(1);
});

test('a lost input-pin response is resolved by reading the winning value', async () => {
  put.mockImplementationOnce((k, v) => {
    values.set(k, v);
    return Promise.reject(new Error('lost response'));
  });
  await expect(pinL2Tuple(state, tuple)).resolves.toBeUndefined();
});

test('an input-pin race with different inputs is refused', async () => {
  put.mockImplementationOnce(k => {
    values.set(k, '{}');
    return Promise.reject(new Error('ParameterAlreadyExists'));
  });
  await expect(pinL2Tuple(state, tuple)).rejects.toThrow('ParameterAlreadyExists');
});

test('an unowned uninitialized portal is refused before the input pin and operator funding', async () => {
  initialized = false;
  await expect(run(opts)).rejects.toThrow('does not own the uninitialized portal');
  expect(put).not.toHaveBeenCalled();
  expect(ensure).not.toHaveBeenCalled();
});

test('the step imports with supplied compiled contract artifacts', async () => {
  const tokenFile = fileURLToPath(
    new URL('../../../noir-contracts.js/artifacts/oxide_token_contract-OxideToken.json', import.meta.url),
  );
  const broadcasterFile = fileURLToPath(
    new URL('../../../noir-contracts.js/artifacts/sipa_broadcaster_contract-SIPABroadcaster.json', import.meta.url),
  );
  const argv = ['--import-l2-token-artifact', tokenFile, '--import-l2-broadcaster-artifact', broadcasterFile];
  await run({ ...opts, argv });
  expect(setToken).toHaveBeenCalledWith(token.address.toString());
  expect(setBroadcaster).toHaveBeenCalledWith(broadcaster.address.toString());
  expect(ensure).not.toHaveBeenCalled();
  values.clear();
  await expect(run({ ...opts, argv: ['--import-l2-token-artifact', broadcasterFile] })).rejects.toThrow(
    'unsupported portal storage layout',
  );
});
