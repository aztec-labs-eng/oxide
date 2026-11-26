// The harness seams that a caller outside the bridges uses: a portal in an existing version, a withdrawal or a refund
// through a given executor call, and a finalization with a relayer payload.
import { type AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';

import { jest } from '@jest/globals';

import { FrozenPortalFixture } from './test_utils/portal/frozen_portal.js';
import type { Portal } from './test_utils/portal/portal.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import { installSelfExecutor, selfExecutorCall } from './test_utils/portal/self_executor.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';

const TIMEOUT = 1_200_000;
const AMOUNT = 1_000n;

describe('e2e_harness_seams', () => {
  let setup: RollupSetup;
  let factory: PortalFactory;
  let portal: Portal;
  let alice: AztecAddress;
  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    setup = await RollupSetup.create({ accounts: { amount: 4 } });
    [alice] = setup.context.accounts;
    factory = new PortalFactory(setup);
    const registry = EthAddress.fromString(
      setup.context.deployL1ContractsValues.l1ContractAddresses.registryAddress.toString(),
    );
    portal = await factory.deployPortal({ mintAmount: AMOUNT, registry });
    await portal.depositAndStore(alice, AMOUNT);
  }, TIMEOUT);

  afterAll(() => setup.teardown());

  it('deploys a portal into an existing version and reuses its TEE registration', async () => {
    const second = await factory.deployPortal({ version: portal });
    expect(second.teeRegistry.address.equals(portal.teeRegistry.address)).toBe(true);
    expect(second.portal.address.equals(portal.portal.address)).toBe(false);
    expect(second.signer.registrationLeafIndex).toBe(portal.signer.registrationLeafIndex);
    await expect(factory.deployPortal({ version: portal, registry: EthAddress.random() })).rejects.toThrow(
      /takes no Registry/,
    );
  });

  it('withdraws through an executor call and finalizes with a relayer payload', async () => {
    const executor = EthAddress.random();
    await installSelfExecutor(setup.context.cheatCodes.eth, executor);
    const initiation = await portal.withdraw(alice, EthAddress.random(), 300n, {
      executorCall: selfExecutorCall(executor),
    });
    expect(initiation.withdrawals[0].finalizationData.executor.equals(executor)).toBe(true);
    await setup.waitForReceiptProven(initiation.receipt);
    await portal.finalizeWithdrawal(initiation, 0, { relayerPayload: Buffer.alloc(0) });
    expect(await portal.getPublicTokenBalance(executor)).toBe(300n);
  });

  it('refuses to make an address with code its own executor', async () => {
    await expect(installSelfExecutor(setup.context.cheatCodes.eth, portal.portal.address)).rejects.toThrow(
      /holds code/,
    );
  });

  it('refunds each kind through the executor call it is given', async () => {
    const fixture = await FrozenPortalFixture.create(setup, {
      amounts: { frozenNote: AMOUNT, frozenDeposit: AMOUNT, unprocessedDeposit: AMOUNT },
    });
    const executors = [EthAddress.random(), EthAddress.random(), EthAddress.random()];
    for (const executor of executors) {
      await installSelfExecutor(setup.context.cheatCodes.eth, executor);
    }
    const unused = EthAddress.random();
    await fixture.portal.refundFrozenNotes({
      owner: fixture.noteOwner,
      l1Recipient: unused,
      notesToRefund: await fixture.portal.refundableFrozenNotes(fixture.noteOwner),
      executorCall: selfExecutorCall(executors[0]),
    });
    await fixture.portal.refundFrozenDeposits({
      l1Recipient: unused,
      l2Recipient: fixture.frozenDeposit.recipient,
      deposits: [fixture.frozenDeposit],
      executorCall: selfExecutorCall(executors[1]),
    });
    const { amount, sharedSecretSalt, recipient, messageLeafIndex } = fixture.unprocessedDeposit;
    await fixture.portal.refundUnprocessedDeposit({
      l1Recipient: unused,
      amount,
      sharedSecretSalt,
      l2Recipient: recipient,
      messageLeafIndex,
      executorCall: selfExecutorCall(executors[2]),
    });
    for (const executor of executors) {
      expect(await fixture.portal.getPublicTokenBalance(executor)).toBe(AMOUNT);
    }
    expect(await fixture.portal.getPublicTokenBalance(unused)).toBe(0n);
  });
});
