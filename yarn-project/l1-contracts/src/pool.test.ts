import { EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';

import type { WithdrawalRecord } from '@oxide/oxide-lib/types.js';

import { describe, expect, it } from '@jest/globals';
import { type Hex, decodeFunctionData, encodeFunctionData } from 'viem';

import { PoolAbi } from './artifacts.js';
import {
  type WithdrawalCompletion,
  completeWithdrawalOperation,
  decodeWithdrawalOperation,
  encodeWithdrawalOperation,
} from './pool.js';
import { WITHDRAW_SELECTOR, decodeWithdrawCall, encodeWithdrawCall } from './withdraw_calldata.js';

const PORTAL = EthAddress.fromString(`0x${'11'.repeat(20)}`);
const SUBSIDY_MANAGER = EthAddress.fromString(`0x${'22'.repeat(20)}`);
const RECIPIENT = EthAddress.fromString(`0x${'33'.repeat(20)}`);

const WITHDRAWAL: WithdrawalRecord = {
  l1Recipient: RECIPIENT,
  amount: 1_000n,
  processorTip: 70n,
  proverTip: 30n,
  randomness: new Fr(0x1234n),
  signature: {
    sLo: new Fr((1n << 128n) - 1n),
    sHi: new Fr(2n),
    rLo: new Fr(3n),
    rHi: new Fr(4n),
  },
};

/** The withdrawal without its creation signature: what a completed call carries as `content`. */
const { signature: _creationSignature, ...CONTENT } = WITHDRAWAL;

const COMPLETION: WithdrawalCompletion = {
  epochNumber: EpochNumber(9),
  numCheckpointsInEpoch: 4n,
  leafIndex: 6n,
  path: [new Fr(7n), new Fr(8n)],
  checkpointNumber: 11,
  withdrawalId: `0x${'aa'.repeat(32)}`,
  teeSignature: `0x${'bb'.repeat(65)}`,
};

const broadcast = () =>
  encodeWithdrawalOperation({ portal: PORTAL, subsidyManager: SUBSIDY_MANAGER, withdrawal: WITHDRAWAL });

function decodeBatch(calldata: Hex) {
  const { args } = decodeFunctionData({ abi: PoolAbi, data: calldata });
  return args as readonly [
    Hex,
    Hex,
    readonly { processData: Hex; subsidyContext: { tip: bigint; epochNumber: bigint; pathLength: bigint } }[],
  ];
}

describe('withdrawal operation calldata', () => {
  it('carries the whole withdrawal and leaves the proof zeroed', () => {
    const [portal, subsidyManager, batch] = decodeBatch(broadcast());
    expect([portal, subsidyManager, batch.length]).toEqual([PORTAL.toString(), SUBSIDY_MANAGER.toString(), 1]);
    expect(batch[0].subsidyContext).toMatchObject({ tip: 70n, epochNumber: 0n, pathLength: 0n });

    const call = decodeWithdrawCall(batch[0].processData);
    expect(call.content).toEqual({
      l1Recipient: RECIPIENT,
      amount: 1_000n,
      processorTip: 70n,
      proverTip: 30n,
      randomness: new Fr(0x1234n),
    });
    // The 64-byte creation signature is what tells this apart from a completed call's 65-byte one.
    expect(call.teeSignature).toHaveLength(2 + 2 * 64);
  });

  it('round-trips the withdrawal', () => {
    expect(decodeWithdrawalOperation(broadcast())).toEqual({
      portal: PORTAL,
      subsidyManager: SUBSIDY_MANAGER,
      withdrawal: WITHDRAWAL,
    });
  });

  it('decodes calldata handed over as a buffer', () => {
    const asBuffer = Buffer.from(broadcast().slice(2), 'hex');
    expect(decodeWithdrawalOperation(asBuffer).withdrawal).toEqual(WITHDRAWAL);
  });

  it('completes the operation with the proof and the finalization signature', () => {
    const [portal, subsidyManager, batch] = decodeBatch(completeWithdrawalOperation(broadcast(), COMPLETION));
    expect([portal, subsidyManager]).toEqual([PORTAL.toString(), SUBSIDY_MANAGER.toString()]);
    // The subsidy context follows the witness the Pool verifies the reward against.
    expect(batch[0].subsidyContext).toMatchObject({ tip: 70n, epochNumber: 9n, pathLength: 2n });
    expect(decodeWithdrawCall(batch[0].processData)).toEqual({
      content: CONTENT,
      epochNumber: 9n,
      numCheckpointsInEpoch: 4n,
      leafIndex: 6n,
      path: COMPLETION.path,
      checkpointNumber: 11n,
      withdrawalId: COMPLETION.withdrawalId,
      teeSignature: COMPLETION.teeSignature,
    });
  });

  it('rejects a completed operation as a broadcast', () => {
    const completed = completeWithdrawalOperation(broadcast(), COMPLETION);
    expect(() => decodeWithdrawalOperation(completed)).toThrow('epochNumber is 9');
  });

  it.each([
    ['a batch of a different size', () => encodeProcessWithdrawals([])],
    [
      'a process call that is not a withdraw',
      () => encodeProcessWithdrawals([{ processData: `0x${'ab'.repeat(8)}`, subsidyContext: emptySubsidyContext() }]),
    ],
    [
      'a creation signature of the wrong length',
      () =>
        encodeProcessWithdrawals([
          {
            processData: encodeWithdrawCall({
              content: WITHDRAWAL,
              epochNumber: 0n,
              numCheckpointsInEpoch: 0n,
              leafIndex: 0n,
              path: [],
              checkpointNumber: 0n,
              withdrawalId: `0x${'00'.repeat(32)}`,
              teeSignature: `0x${'cd'.repeat(65)}`,
            }),
            subsidyContext: emptySubsidyContext(),
          },
        ]),
    ],
  ])('rejects %s', (_name, build) => {
    expect(() => decodeWithdrawalOperation(build())).toThrow();
  });

  it('rejects a call to another Pool function', () => {
    const notAWithdrawal = `0x${'ab'.repeat(4)}` as Hex;
    expect(() => decodeWithdrawalOperation(notAWithdrawal)).toThrow();
  });
});

function emptySubsidyContext() {
  return {
    operationSelector: WITHDRAW_SELECTOR,
    epochNumber: EpochNumber(0),
    messageLeafIndex: 0n,
    pathLength: 0n,
    tip: 0n,
    policyData: '0x' as Hex,
  };
}

function encodeProcessWithdrawals(
  withdrawals: { processData: Hex; subsidyContext: ReturnType<typeof emptySubsidyContext> }[],
): Hex {
  return encodeFunctionData({
    abi: PoolAbi,
    functionName: 'processWithdrawals',
    args: [
      PORTAL.toString(),
      SUBSIDY_MANAGER.toString(),
      withdrawals.map(w => ({
        processData: w.processData,
        subsidyContext: { ...w.subsidyContext, epochNumber: BigInt(w.subsidyContext.epochNumber) },
      })),
    ],
  });
}
