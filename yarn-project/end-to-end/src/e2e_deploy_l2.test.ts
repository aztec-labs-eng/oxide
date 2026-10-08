import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';

import { deployPortalFactory } from '@oxide/l1-contracts';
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

test('the production L2 tuple publishes the token that the factory deploys the portal with', async () => {
  const { aztecNode, wallet, accounts, deployL1ContractsValues } = rollup.context;
  const { l1Client, l1ContractAddresses, rollupVersion } = deployL1ContractsValues;
  const owner = EthAddress.fromString(l1Client.account.address);
  const teeRegistry = await deployLocalTeeRegistry(l1Client, {
    registry: l1ContractAddresses.registryAddress,
    rollupVersion: BigInt(rollupVersion),
  });
  const factory = await deployPortalFactory(l1Client, {
    owner,
    teeRegistry: teeRegistry.address,
    registry: l1ContractAddresses.registryAddress,
    rollupVersion: BigInt(rollupVersion),
    verifiers: { frozenNotes: owner, frozenDeposit: owner, unprocessedDeposit: owner },
  });
  const portalArgs = {
    underlying: owner,
    txAmountCap: TX_AMOUNT_CAP,
    rate: 0n,
    globalLimit: 10n ** 27n,
  };
  const predictedPortal = await factory.predictPortalAddress(portalArgs);
  const tuple = await predictL2Tuple({
    deploymentEnv: 'dev',
    version: 'l2-rehearsal',
    chainId: String(l1Client.chain.id),
    registry: l1ContractAddresses.registryAddress.toString(),
    rollupVersion: String(rollupVersion),
    portal: predictedPortal.toString(),
    teeRegistry: teeRegistry.address.toString(),
    name: 'Test',
    symbol: 'TEST',
    decimals: 18,
    maxNoteAmount: String(TX_AMOUNT_CAP),
  });
  await applyL2Tuple(aztecNode, tuple, { wallet, address: accounts[0] });
  const { portal } = await factory.deployPortal(
    portalArgs,
    AztecAddress.fromStringUnsafe(tuple.token.instance.address),
    { waitForReceipt: true },
  );
  const l2Token = await portal.getL2Portal();
  expect(l2Token.toString()).toBe(tuple.token.instance.address);
  const token = tuple.token.instance;
  const published = recordInstance((await aztecNode.getContract(AztecAddress.fromStringUnsafe(token.address)))!);
  expect(published).toEqual(token);
  expect(await readL2Tuple(aztecNode, tuple)).toEqual({
    tokenPublished: true,
    tokenLocked: true,
    broadcasterPublished: true,
  });
  const blocks = await aztecNode.getBlockNumber();
  await applyL2Tuple(aztecNode, tuple, { wallet, address: accounts[0] });
  expect(await aztecNode.getBlockNumber()).toBe(blocks);
});
