import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { TxHash } from '@aztec/stdlib/tx';

import { type OxidePortalContract, encodeWithdrawalOperation } from '@oxide/l1-contracts';
import { L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';
import type { WithdrawalRecord } from '@oxide/oxide-lib/types.js';

import { describe, expect, it, jest } from '@jest/globals';

import type { PendingL1Operation } from '../state/types.js';
import { WithdrawalCompletion } from './withdrawal_completion.js';

const POOL = EthAddress.random();
const PORTAL = EthAddress.random();
const SUBSIDY_MANAGER = EthAddress.random();
const L2_TOKEN = AztecAddress.fromBigIntUnsafe(7n);
const L2_TX = TxHash.random();

const WITHDRAWAL: WithdrawalRecord = {
  l1Recipient: EthAddress.random(),
  amount: 1_000n,
  processorTip: 70n,
  proverTip: 30n,
  randomness: new Fr(0x99n),
  signature: { sLo: new Fr(1n), sHi: new Fr(2n), rLo: new Fr(3n), rHi: new Fr(4n) },
};

function operation(calldata: Buffer): PendingL1Operation {
  return {
    operationId: `0x${'ab'.repeat(32)}`,
    sipaBroadcaster: AztecAddress.fromBigIntUnsafe(9n),
    l2TxHash: L2_TX.toString(),
    l2BlockNumber: 5n,
    target: POOL,
    payoutToken: EthAddress.random(),
    calldata,
    condition: L1OperationCondition.messageInOutbox(),
    status: 'waiting',
    attempts: 0,
  };
}

const broadcast = () =>
  Buffer.from(
    encodeWithdrawalOperation({ portal: PORTAL, subsidyManager: SUBSIDY_MANAGER, withdrawal: WITHDRAWAL }).slice(2),
    'hex',
  );

const portal = () =>
  ({
    address: PORTAL,
    getRollupVersion: () => Promise.resolve(1n),
    getChainId: () => 31337,
  }) as unknown as OxidePortalContract;

function completion(chain: unknown) {
  return new WithdrawalCompletion(chain as never, portal(), L2_TOKEN, {} as never);
}

describe('WithdrawalCompletion.outboxStatus', () => {
  it('is ready once the burn message has a witness', async () => {
    const getL2ToL1MembershipWitness = jest.fn(() => Promise.resolve({ leafIndex: 1n }));
    await expect(completion({ getL2ToL1MembershipWitness }).outboxStatus(operation(broadcast()))).resolves.toBe(
      'ready',
    );
    // The hash is derived from the broadcast record alone; no tx effect is read.
    expect(getL2ToL1MembershipWitness).toHaveBeenCalledTimes(1);
  });

  it('waits while the burn message has no witness yet', async () => {
    const chain = { getL2ToL1MembershipWitness: () => Promise.resolve(undefined) };
    await expect(completion(chain).outboxStatus(operation(broadcast()))).resolves.toBe('waiting');
  });

  it('waits when the witness lookup itself fails', async () => {
    const chain = {
      getL2ToL1MembershipWitness: () => Promise.reject(new Error('node unreachable')),
    };
    await expect(completion(chain).outboxStatus(operation(broadcast()))).resolves.toBe('waiting');
  });

  it('is unrecoverable when the broadcast carries no withdrawal', async () => {
    const chain = { getL2ToL1MembershipWitness: jest.fn() };
    const calldata = Buffer.from('deadbeef', 'hex');
    await expect(completion(chain).outboxStatus(operation(calldata))).resolves.toBe('unrecoverable');
    expect(chain.getL2ToL1MembershipWitness).not.toHaveBeenCalled();
  });
});
