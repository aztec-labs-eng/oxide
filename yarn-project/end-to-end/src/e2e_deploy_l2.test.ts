import { EthAddress } from '@aztec/aztec.js/addresses';

import { deployOxidePortal } from '@oxide/l1-contracts';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import {
  applyL2Tuple,
  l2Salt,
  predictL2Tuple,
  readL2Tuple,
  recordInstance,
} from '@oxide/scripts/deploy/desired/l2_tuple.js';

import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';

import { RollupSetup } from './test_utils/rollup/rollup_setup.js';
import { deployLocalTeeRegistry } from './test_utils/tee/deploy_local_tee_registry.js';

let rollup: RollupSetup;
jest.setTimeout(300_000);
beforeAll(async () => {
  rollup = await RollupSetup.create({ numberOfAccounts: 1 });
});
afterAll(async () => {
  await rollup?.teardown();
});

test('the production L2 tuple recovers a published initializer and a lost L1 response on a local rollup', async () => {
  const { aztecNode, wallet, accounts, deployL1ContractsValues } = rollup.context;
  const { l1Client, l1ContractAddresses, rollupVersion } = deployL1ContractsValues;
  const owner = EthAddress.fromString(l1Client.account.address);
  const teeRegistry = await deployLocalTeeRegistry(l1Client, {
    registry: l1ContractAddresses.registryAddress,
    rollupVersion: BigInt(rollupVersion),
  });
  const portal = await deployOxidePortal(l1Client, {
    owner,
    fpcFunder: owner,
    fpcFundingCut: 0n,
    certManager: owner,
    nitroValidator: owner,
    teeRegistry: teeRegistry.address,
    underlying: owner,
    registry: l1ContractAddresses.registryAddress,
    rollupVersion: BigInt(rollupVersion),
    verifiers: { frozenNotes: owner, frozenDeposit: owner, unprocessedDeposit: owner },
    rate: 0n,
    globalLimit: 10n ** 27n,
  });
  const inputs = {
    deploymentEnv: 'dev',
    version: 'l2-rehearsal',
    chainId: String(l1Client.chain.id),
    registry: l1ContractAddresses.registryAddress.toString(),
    rollupVersion: String(rollupVersion),
    portal: portal.address.toString(),
    name: 'Test',
    symbol: 'TEST',
    decimals: 18,
  };
  const tuple = await predictL2Tuple(inputs);
  const method = OxideTokenContract.deploy(wallet, portal.address, inputs.name, inputs.symbol, inputs.decimals, {
    salt: l2Salt(inputs, 'token'),
    universalDeploy: true,
  });
  expect(recordInstance(await method.getInstance())).toEqual(tuple.token.instance);
  await method.send({ from: accounts[0], skipInitialization: true });
  expect((await readL2Tuple(aztecNode, portal, tuple)).tokenInitialized).toBe(false);
  const initialize = portal.initialize.bind(portal);
  const spy = jest.spyOn(portal, 'initialize').mockImplementationOnce(async (...args) => {
    await initialize(...args);
    throw new Error('lost successful L1 initialize response');
  });
  await expect(applyL2Tuple(aztecNode, portal, tuple, { wallet, address: accounts[0] })).rejects.toThrow(
    'lost successful L1 initialize response',
  );
  const published = recordInstance((await aztecNode.getContract(await method.getAddress()))!);
  expect(published).toEqual(tuple.token.instance);
  expect((await readL2Tuple(aztecNode, portal, tuple)).portalInitialized).toBe(true);
  expect(await applyL2Tuple(aztecNode, portal, tuple, { wallet, address: accounts[0] })).toEqual({
    tokenPublished: true,
    tokenInitialized: true,
    portalInitialized: true,
    broadcasterPublished: true,
  });
  expect(spy).toHaveBeenCalledTimes(1);
  const blocks = await aztecNode.getBlockNumber();
  await applyL2Tuple(aztecNode, portal, tuple, { wallet, address: accounts[0] });
  expect(await aztecNode.getBlockNumber()).toBe(blocks);
  expect(spy).toHaveBeenCalledTimes(1);
});
