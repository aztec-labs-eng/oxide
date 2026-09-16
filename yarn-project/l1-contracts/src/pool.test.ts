import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';
import { type Hex, decodeFunctionData } from 'viem';

import { PoolAbi } from './artifacts.js';
import { type ProcessWithdrawalRequest, encodeWithdrawalBroadcast, spliceWithdrawalRequest } from './pool.js';

const PORTAL = EthAddress.fromString(`0x${'11'.repeat(20)}`);
const SUBSIDY_MANAGER = EthAddress.fromString(`0x${'22'.repeat(20)}`);

function request(processDataBytes: number, policyDataBytes: number): ProcessWithdrawalRequest {
  return {
    processData: `0x${'ab'.repeat(processDataBytes)}`,
    subsidyContext: {
      operationSelector: '0xdeadbeef',
      epochNumber: 7 as ProcessWithdrawalRequest['subsidyContext']['epochNumber'],
      messageLeafIndex: 3n,
      pathLength: 12n,
      tip: 5n,
      policyData: `0x${'cd'.repeat(policyDataBytes)}`,
    },
  };
}

function decode(calldata: Hex) {
  const { args } = decodeFunctionData({ abi: PoolAbi, data: calldata });
  return args as readonly [Hex, Hex, readonly { processData: Hex; subsidyContext: { tip: bigint } }[]];
}

describe('withdrawal broadcast calldata', () => {
  it('broadcasts an empty batch', () => {
    const [portal, subsidyManager, batch] = decode(encodeWithdrawalBroadcast(PORTAL, SUBSIDY_MANAGER));
    expect([portal, subsidyManager, batch]).toEqual([PORTAL.toString(), SUBSIDY_MANAGER.toString(), []]);
  });

  // Guards the splice against a parameter added after `_withdrawals`, which would silently decode to wrong values.
  it.each([
    [1, 1],
    [32, 64],
    [133, 0],
  ])('round-trips a request with %i processData and %i policyData bytes', (processDataBytes, policyDataBytes) => {
    const entry = request(processDataBytes, policyDataBytes);
    const broadcast = Buffer.from(encodeWithdrawalBroadcast(PORTAL, SUBSIDY_MANAGER).slice(2), 'hex');
    expect(decode(spliceWithdrawalRequest(broadcast, entry))).toEqual([
      PORTAL.toString(),
      SUBSIDY_MANAGER.toString(),
      [
        {
          processData: entry.processData,
          subsidyContext: { ...entry.subsidyContext, epochNumber: BigInt(entry.subsidyContext.epochNumber) },
        },
      ],
    ]);
  });

  it('rejects a broadcast whose batch is not empty', () => {
    const spliced = spliceWithdrawalRequest(
      Buffer.from(encodeWithdrawalBroadcast(PORTAL, SUBSIDY_MANAGER).slice(2), 'hex'),
      request(4, 4),
    );
    expect(() => spliceWithdrawalRequest(Buffer.from(spliced.slice(2), 'hex'), request(4, 4))).toThrow(
      'empty batch length word',
    );
  });
});
