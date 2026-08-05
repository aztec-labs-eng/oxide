import { EthAddress } from '@aztec/aztec.js/addresses';

import { OperationExecutorAbi } from '@oxide/l1-contracts';

import { describe, expect, it } from '@jest/globals';
import { decodeFunctionData } from 'viem';

import { EXECUTOR_MIN_PAYOUT, buildExecutorCall } from './executor_call.js';

const EXECUTOR = EthAddress.random();
const TARGET = EthAddress.random();
const PAYOUT_TOKEN = EthAddress.random();

describe('buildExecutorCall', () => {
  it('targets the executor and encodes execute(target, data, payoutToken, minPayout)', () => {
    const call = buildExecutorCall({
      executor: EXECUTOR,
      target: TARGET,
      data: '0xdeadbeef',
      payoutToken: PAYOUT_TOKEN,
      minPayout: 7n,
    });

    expect(call.to).toBe(EXECUTOR.toString());
    const decoded = decodeFunctionData({ abi: OperationExecutorAbi, data: call.data });
    expect(decoded.functionName).toBe('execute');
    expect(decoded.args).toEqual([TARGET.toChecksumString(), '0xdeadbeef', PAYOUT_TOKEN.toChecksumString(), 7n]);
  });

  it('defaults minPayout to the positive-payment floor of 1', () => {
    const call = buildExecutorCall({
      executor: EXECUTOR,
      target: TARGET,
      data: '0x',
      payoutToken: PAYOUT_TOKEN,
    });

    const decoded = decodeFunctionData({ abi: OperationExecutorAbi, data: call.data });
    expect(decoded.args[3]).toBe(EXECUTOR_MIN_PAYOUT);
    expect(EXECUTOR_MIN_PAYOUT).toBe(1n);
  });
});
