// The harness seams that a caller outside the bridges uses: a portal in an existing version, a withdrawal or a refund
// through a given executor call, and a finalization with a relayer payload.
import { type AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';

import { jest } from '@jest/globals';

import { FrozenPortalFixture } from './test_utils/portal/frozen_portal.js';
import type { Portal } from './test_utils/portal/portal.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import {
  ExecutorFlow,
  executeCalldata,
  installSelfExecutor,
  loggedCalldata,
} from './test_utils/portal/self_executor.js';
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
    const executorCall = {
      executor: EthAddress.random(),
      userPayload: Buffer.from('withdrawal user payload'),
      relayerPayload: Buffer.from('withdrawal relayer payload'),
    };
    await installSelfExecutor(setup.context.cheatCodes.eth, executorCall.executor, { logCalldata: true });
    const initiation = await portal.withdraw(alice, EthAddress.random(), 300n, { executorCall });
    expect(initiation.withdrawals[0].finalizationData.executor.equals(executorCall.executor)).toBe(true);
    await setup.waitForReceiptProven(initiation.receipt);
    const receipt = await portal.finalizeWithdrawal(initiation, 0, { relayerPayload: executorCall.relayerPayload });
    expect(loggedCalldata(receipt, executorCall.executor)).toEqual([
      executeCalldata(ExecutorFlow.Withdrawal, 300n, executorCall),
    ]);
    expect(await portal.getPublicTokenBalance(executorCall.executor)).toBe(300n);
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
    const [notesCall, depositsCall, unprocessedCall] = ['frozen notes', 'frozen deposits', 'unprocessed deposit'].map(
      refund => ({
        executor: EthAddress.random(),
        userPayload: Buffer.from(`${refund} refund user payload`),
        relayerPayload: Buffer.from(`${refund} refund relayer payload`),
      }),
    );
    const executorCalls = [notesCall, depositsCall, unprocessedCall];
    for (const { executor } of executorCalls) {
      await installSelfExecutor(setup.context.cheatCodes.eth, executor, { logCalldata: true });
    }
    const unused = EthAddress.random();
    const notesReceipt = await fixture.portal.refundFrozenNotes({
      owner: fixture.noteOwner,
      l1Recipient: unused,
      notesToRefund: await fixture.portal.refundableFrozenNotes(fixture.noteOwner),
      executorCall: notesCall,
    });
    expect(loggedCalldata(notesReceipt, notesCall.executor)).toEqual([
      executeCalldata(ExecutorFlow.FrozenNotesRefund, AMOUNT, notesCall),
    ]);
    const depositsReceipt = await fixture.portal.refundFrozenDeposits({
      l1Recipient: unused,
      l2Recipient: fixture.frozenDeposit.recipient,
      deposits: [fixture.frozenDeposit],
      executorCall: depositsCall,
    });
    expect(loggedCalldata(depositsReceipt, depositsCall.executor)).toEqual([
      executeCalldata(ExecutorFlow.FrozenDepositsRefund, AMOUNT, depositsCall),
    ]);
    const { amount, sharedSecretSalt, recipient, messageLeafIndex } = fixture.unprocessedDeposit;
    const unprocessedReceipt = await fixture.portal.refundUnprocessedDeposit({
      l1Recipient: unused,
      amount,
      sharedSecretSalt,
      l2Recipient: recipient,
      messageLeafIndex,
      executorCall: unprocessedCall,
    });
    expect(loggedCalldata(unprocessedReceipt, unprocessedCall.executor)).toEqual([
      executeCalldata(ExecutorFlow.UnprocessedDepositRefund, AMOUNT, unprocessedCall),
    ]);
    for (const { executor } of executorCalls) {
      expect(await fixture.portal.getPublicTokenBalance(executor)).toBe(AMOUNT);
    }
    expect(await fixture.portal.getPublicTokenBalance(unused)).toBe(0n);
  });
});
