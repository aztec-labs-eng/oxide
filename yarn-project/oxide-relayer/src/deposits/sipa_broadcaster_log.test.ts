import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { BlockHash } from '@aztec/stdlib/block';
import { MAX_LOGS_PER_TAG } from '@aztec/stdlib/interfaces/api-limit';
import { LogCursor, type LogResult } from '@aztec/stdlib/logs';

import { describe, expect, it, jest } from '@jest/globals';

import { fetchSipaBroadcastLogs } from './sipa_broadcaster_log.js';

interface Args {
  recipientCommitment: Fr;
  recoveryAddress: EthAddress;
  depositPool: EthAddress;
  depositFeeStore: EthAddress;
  resweepable: boolean;
}

function buildLogData(args: Args): Fr[] {
  // field 0 is the siloed broadcast tag the kernel prepends; the decoder reads the payload from field 1.
  return [
    Fr.random(),
    args.recipientCommitment,
    args.recoveryAddress.toField(),
    args.depositPool.toField(),
    args.depositFeeStore.toField(),
    new Fr(args.resweepable ? 1n : 0n),
  ];
}

function logAt(blockNumber: number, logIndexWithinTx = 0, logData: Fr[] = buildLogData(randomArgs())): LogResult {
  return {
    blockNumber,
    txIndexWithinBlock: 0,
    logIndexWithinTx,
    txHash: { toString: () => `0x${blockNumber}` },
    logData,
  } as unknown as LogResult;
}

function randomArgs(): Args {
  return {
    recipientCommitment: Fr.random(),
    recoveryAddress: EthAddress.random(),
    depositPool: EthAddress.random(),
    depositFeeStore: EthAddress.random(),
    resweepable: Math.random() < 0.5,
  };
}

function fakeNode(pages: LogResult[][]): { node: AztecNode; calls: jest.Mock } {
  const calls = jest.fn((_query: unknown) => Promise.resolve([pages.shift() ?? []]));
  return { node: { getPrivateLogsByTags: calls } as unknown as AztecNode, calls: calls as unknown as jest.Mock };
}

describe('fetchSipaBroadcastLogs', () => {
  const sipaBroadcaster = AztecAddress.fromBigIntUnsafe(123n);
  const referenceBlock = BlockHash.random();

  const fetchParams = (overrides: Partial<Parameters<typeof fetchSipaBroadcastLogs>[1]> = {}) => ({
    sipaBroadcaster,
    fromBlock: 0,
    toBlock: 100,
    referenceBlock,
    ...overrides,
  });

  it('decodes the broadcast payload', async () => {
    const args = randomArgs();
    const { node } = fakeNode([[logAt(5, 3, buildLogData(args))]]);
    const logs = await fetchSipaBroadcastLogs(node, fetchParams());
    expect(logs).toHaveLength(1);
    expect(logs[0].recipientCommitment.equals(args.recipientCommitment)).toBe(true);
    expect(logs[0].recoveryAddress.equals(args.recoveryAddress)).toBe(true);
    expect(logs[0].depositPool.equals(args.depositPool)).toBe(true);
    expect(logs[0].depositFeeStore.equals(args.depositFeeStore)).toBe(true);
    expect(logs[0].resweepable).toBe(args.resweepable);
    expect(logs[0].blockNumber).toBe(5);
    expect(logs[0].logIndexWithinTx).toBe(3);
  });

  it('throws on a log too short to hold the payload', async () => {
    const { node } = fakeNode([[logAt(5, 0, [Fr.random(), Fr.random()])]]);
    await expect(fetchSipaBroadcastLogs(node, fetchParams())).rejects.toThrow();
  });

  it('queries only unprocessed proven blocks', async () => {
    const { node, calls } = fakeNode([[logAt(10), logAt(15)]]);
    const logs = await fetchSipaBroadcastLogs(node, fetchParams({ fromBlock: 8, toBlock: 15 }));
    expect(logs.map(l => l.blockNumber)).toEqual([10, 15]);
    expect(calls).toHaveBeenCalledWith({
      tags: [expect.anything()],
      fromBlock: 9,
      toBlock: 16,
      referenceBlock,
    });
  });

  it('uses cursor pagination within the proven range', async () => {
    const fullPage = Array.from({ length: MAX_LOGS_PER_TAG }, (_, i) => logAt(10, i));
    const finalPage = [logAt(11)];
    const { node, calls } = fakeNode([fullPage, finalPage]);
    const logs = await fetchSipaBroadcastLogs(node, fetchParams({ fromBlock: 8, toBlock: 15 }));
    expect(logs).toHaveLength(MAX_LOGS_PER_TAG + 1);
    expect(calls).toHaveBeenCalledTimes(2);
    expect(calls).toHaveBeenNthCalledWith(2, {
      tags: [{ tag: expect.anything(), afterLog: LogCursor.fromLog(fullPage[MAX_LOGS_PER_TAG - 1]) }],
      fromBlock: 9,
      toBlock: 16,
      referenceBlock,
    });
  });

  it('propagates a reorg error from the reference block guard', async () => {
    const node = {
      getPrivateLogsByTags: jest.fn(() =>
        Promise.reject(new Error('Block not found in the node. This might indicate a reorg has occurred.')),
      ),
    } as unknown as AztecNode;
    await expect(fetchSipaBroadcastLogs(node, fetchParams({ toBlock: 10 }))).rejects.toThrow(/reorg/);
  });
});
