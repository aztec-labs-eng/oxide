import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';

import { deployOxidePortal } from '@oxide/l1-contracts';
import { applyL2Tuple, predictL2Tuple, readL2Tuple, recordInstance } from '@oxide/scripts/deploy/desired/l2_tuple.js';

import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';

import { TX_AMOUNT_CAP } from './test_utils/portal/portal_factory.js';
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

test('the production L2 tuple publishes the token and recovers a lost L1 response on a local rollup', async () => {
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
    teeRegistry: teeRegistry.address,
    underlying: owner,
    registry: l1ContractAddresses.registryAddress,
    rollupVersion: BigInt(rollupVersion),
    verifiers: { frozenNotes: owner, frozenDeposit: owner, unprocessedDeposit: owner },
    txAmountCap: TX_AMOUNT_CAP,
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
    teeRegistry: teeRegistry.address.toString(),
    name: 'Test',
    symbol: 'TEST',
    decimals: 18,
    maxNoteAmount: String(TX_AMOUNT_CAP),
  };
  const tuple = await predictL2Tuple(inputs);
  const initialize = portal.initialize.bind(portal);
  const spy = jest.spyOn(portal, 'initialize').mockImplementationOnce(async (...args) => {
    await initialize(...args);
    throw new Error('lost successful L1 initialize response');
  });
  await expect(applyL2Tuple(aztecNode, portal, tuple, { wallet, address: accounts[0] })).rejects.toThrow(
    'lost successful L1 initialize response',
  );
  const token = tuple.token.instance;
  const published = recordInstance((await aztecNode.getContract(AztecAddress.fromStringUnsafe(token.address)))!);
  expect(published).toEqual(token);
  expect((await readL2Tuple(aztecNode, portal, tuple)).portalInitialized).toBe(true);
  expect(await applyL2Tuple(aztecNode, portal, tuple, { wallet, address: accounts[0] })).toEqual({
    tokenPublished: true,
    tokenLocked: true,
    portalInitialized: true,
    broadcasterPublished: true,
  });
  expect(spy).toHaveBeenCalledTimes(1);
  const blocks = await aztecNode.getBlockNumber();
  await applyL2Tuple(aztecNode, portal, tuple, { wallet, address: accounts[0] });
  expect(await aztecNode.getBlockNumber()).toBe(blocks);
  expect(spy).toHaveBeenCalledTimes(1);
});
