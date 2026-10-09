import { Fr } from '@aztec-labs/aztec.js/fields';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { TxHash } from '@aztec-labs/stdlib/tx';

import type { buildWithdrawalPortalCalldata as buildCalldata } from '@oxide/oxide-client/atlatl/process_finalization_request.js';
import { L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { encodePlainRelayerPayload } from '@oxide/oxide-lib/plain_withdrawal.js';
import type { PortalDomain } from '@oxide/oxide-lib/types.js';
import type { WithdrawalFinalizationData } from '@oxide/oxide-lib/withdrawal_finalization_data.js';
import { encodeFinalizationRequest } from '@oxide/oxide-lib/withdrawal_finalization_request.js';

import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';

import type { PendingL1Operation } from '../state/types.js';
import { initiationFixture, plainFinalizationData } from './initiation_fixture.js';

const buildWithdrawalPortalCalldata = jest.fn<typeof buildCalldata>(() => Promise.resolve('0x'));
jest.unstable_mockModule('@oxide/oxide-client/atlatl/process_finalization_request.js', () => ({
  buildWithdrawalPortalCalldata,
}));
jest.unstable_mockModule('@oxide/oxide-client/archive_ref.js', () => ({
  resolveBurnCheckpointArchive: () => Promise.resolve(Fr.random()),
}));
const { WithdrawalCompletion } = await import('./withdrawal_completion.js');

const plainWithdrawalExecutor = EthAddress.random();
const operationExecutor = EthAddress.random();
const withdrawalSubsidy = EthAddress.random();
let portalDomain: PortalDomain;

beforeAll(async () => {
  portalDomain = {
    l1Portal: EthAddress.random(),
    l2Token: await AztecAddress.random(),
    teeRegistry: EthAddress.random(),
    rollupVersion: 4n,
    l1ChainId: 1n,
  };
});

beforeEach(() => {
  buildWithdrawalPortalCalldata.mockClear();
});

async function completionFor(withdrawals: WithdrawalFinalizationData[], witness: unknown = undefined) {
  const fixture = await initiationFixture(portalDomain, withdrawals);
  const getL2ToL1MembershipWitness = jest.fn((..._args: unknown[]) => Promise.resolve(witness));
  const chain = { ...fixture.node, getL2ToL1MembershipWitness } as any;
  const portal = {
    address: portalDomain.l1Portal,
    getRollupVersion: () => Promise.resolve(portalDomain.rollupVersion),
    getChainId: () => portalDomain.l1ChainId,
  } as any;
  const completion = new WithdrawalCompletion(
    chain,
    portal,
    portalDomain.l2Token,
    { teeRegistry: portalDomain.teeRegistry } as any,
    plainWithdrawalExecutor,
    operationExecutor,
    withdrawalSubsidy,
  );
  return { completion, fixture, getL2ToL1MembershipWitness };
}

function operation(args: { txHash: string; calldata: Buffer; target?: EthAddress }): PendingL1Operation {
  return {
    operationId: `0x${'ab'.repeat(32)}`,
    broadcaster: AztecAddress.ZERO,
    l2TxHash: args.txHash,
    l2BlockNumber: 1n,
    target: args.target ?? portalDomain.l1Portal,
    payoutToken: EthAddress.random(),
    calldata: args.calldata,
    condition: L1OperationCondition.messageInOutbox(),
    status: 'waiting',
    attempts: 0,
    createdAt: new Date(),
  };
}

describe('WithdrawalCompletion.outboxStatus', () => {
  it('is ready once the requested withdrawal has an Outbox witness, and looks it up by its message position', async () => {
    const withdrawals = [
      plainFinalizationData({ executor: plainWithdrawalExecutor }),
      plainFinalizationData({ executor: plainWithdrawalExecutor }),
    ];
    const { completion, fixture, getL2ToL1MembershipWitness } = await completionFor(withdrawals, {});
    const calldata = encodeFinalizationRequest({ withdrawalIndex: 1, finalizationData: withdrawals[1] });

    await expect(completion.outboxStatus(operation({ txHash: fixture.txHash.toString(), calldata }))).resolves.toBe(
      'ready',
    );
    expect(getL2ToL1MembershipWitness).toHaveBeenCalledWith(fixture.txHash, fixture.effect.l2ToL1Msgs[1], 1);
  });

  it('waits while the message has no witness', async () => {
    const withdrawals = [plainFinalizationData({ executor: plainWithdrawalExecutor })];
    const { completion, fixture } = await completionFor(withdrawals);
    const calldata = encodeFinalizationRequest({ withdrawalIndex: 0, finalizationData: withdrawals[0] });
    await expect(completion.outboxStatus(operation({ txHash: fixture.txHash.toString(), calldata }))).resolves.toBe(
      'waiting',
    );
  });

  it('waits when the tx effect cannot be read yet', async () => {
    const withdrawals = [plainFinalizationData({ executor: plainWithdrawalExecutor })];
    const { completion } = await completionFor(withdrawals, {});
    const calldata = encodeFinalizationRequest({ withdrawalIndex: 0, finalizationData: withdrawals[0] });
    // The fixture node serves only its own tx.
    const unknownTx = TxHash.random().toString();
    await expect(completion.outboxStatus(operation({ txHash: unknownTx, calldata }))).resolves.toBe('waiting');
  });

  it('is unrecoverable for a malformed request, another portal, an unknown executor, or an unattested withdrawal', async () => {
    const withdrawals = [plainFinalizationData({ executor: plainWithdrawalExecutor })];
    const { completion, fixture } = await completionFor(withdrawals, {});
    const txHash = fixture.txHash.toString();
    const valid = encodeFinalizationRequest({ withdrawalIndex: 0, finalizationData: withdrawals[0] });
    const cases = [
      operation({ txHash, calldata: Buffer.from('not a request') }),
      operation({ txHash, calldata: valid, target: EthAddress.random() }),
      operation({
        txHash,
        calldata: encodeFinalizationRequest({
          withdrawalIndex: 0,
          finalizationData: plainFinalizationData({ executor: EthAddress.random() }),
        }),
      }),
      operation({
        txHash,
        calldata: encodeFinalizationRequest({
          withdrawalIndex: 0,
          finalizationData: plainFinalizationData({ executor: plainWithdrawalExecutor }),
        }),
      }),
    ];
    for (const op of cases) {
      await expect(completion.outboxStatus(op)).resolves.toBe('unrecoverable');
    }
  });
});

describe('WithdrawalCompletion.resolveCalldata', () => {
  it('settles through the operation executor and claims the configured withdrawal subsidy', async () => {
    const withdrawals = [plainFinalizationData({ executor: plainWithdrawalExecutor })];
    const { completion, fixture } = await completionFor(withdrawals, {});
    const calldata = encodeFinalizationRequest({ withdrawalIndex: 0, finalizationData: withdrawals[0] });

    await completion.resolveCalldata(operation({ txHash: fixture.txHash.toString(), calldata }));
    expect(buildWithdrawalPortalCalldata).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        relayerPayload: encodePlainRelayerPayload({ tipRecipient: operationExecutor, withdrawalSubsidy }),
      }),
    );
  });
});
