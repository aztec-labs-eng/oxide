import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { MAX_LOGS_PER_TAG } from '@aztec/stdlib/interfaces/api-limit';
import type { TxScopedL2Log } from '@aztec/stdlib/logs';

import { describe, expect, it, jest } from '@jest/globals';

import {
  SIPA_BROADCAST_TAG,
  computeSipaBroadcasterTag,
  decodeSipaBroadcastLog,
  fetchSipaBroadcasterDepositLogs,
  isSipaBroadcastLog,
} from './sipa_broadcaster_log.js';

interface Args {
  recipientHash: Fr;
  recoveryAddress: EthAddress;
  depositPool: EthAddress;
  depositFeeStore: EthAddress;
}

function buildLog(args: Args): Fr[] {
  // field 0 is the siloed note tag the kernel prepends; the decoder reads from field 1.
  return [
    Fr.random(),
    SIPA_BROADCAST_TAG,
    args.recipientHash,
    args.recoveryAddress.toField(),
    args.depositPool.toField(),
    args.depositFeeStore.toField(),
  ];
}

describe('sipa broadcast log', () => {
  it('decodes a SIPA broadcast log', () => {
    const args: Args = {
      recipientHash: Fr.random(),
      recoveryAddress: EthAddress.random(),
      depositPool: EthAddress.random(),
      depositFeeStore: EthAddress.random(),
    };
    const fields = buildLog(args);

    expect(isSipaBroadcastLog(fields)).toBe(true);
    const decoded = decodeSipaBroadcastLog(fields);
    expect(decoded.recipientHash.equals(args.recipientHash)).toBe(true);
    expect(decoded.recoveryAddress.equals(args.recoveryAddress)).toBe(true);
    expect(decoded.depositPool.equals(args.depositPool)).toBe(true);
    expect(decoded.depositFeeStore.equals(args.depositFeeStore)).toBe(true);
  });

  it('rejects a log whose payload tag does not match', () => {
    const fields = [Fr.random(), Fr.random(), Fr.random()];
    expect(isSipaBroadcastLog(fields)).toBe(false);
    expect(() => decodeSipaBroadcastLog(fields)).toThrow();
  });
});

function logAt(blockNumber: number): TxScopedL2Log {
  return { blockNumber } as unknown as TxScopedL2Log;
}

function fakeNode(pages: TxScopedL2Log[][]): { node: AztecNode; calls: jest.Mock } {
  const calls = jest.fn((_tags: unknown, page: number = 0) => Promise.resolve([pages[page] ?? []]));
  return { node: { getPrivateLogsByTags: calls } as unknown as AztecNode, calls: calls as unknown as jest.Mock };
}

describe('fetchSipaBroadcasterDepositLogs', () => {
  const sipaBroadcaster = AztecAddress.fromBigInt(123n);

  it('silos the tag by broadcaster so distinct broadcasters get distinct tags', async () => {
    const a = await computeSipaBroadcasterTag(sipaBroadcaster);
    const b = await computeSipaBroadcasterTag(AztecAddress.fromBigInt(456n));
    expect(a.equals(await computeSipaBroadcasterTag(sipaBroadcaster))).toBe(true);
    expect(a.equals(b)).toBe(false);
  });

  it('returns logs above fromBlock sorted by block and counts the proven prefix as the offset', async () => {
    const { node } = fakeNode([[logAt(5), logAt(15), logAt(25), logAt(10)]]);
    const { logs, logOffset } = await fetchSipaBroadcasterDepositLogs(node, {
      sipaBroadcaster,
      fromBlock: 8,
      provenBlock: 15,
      fromLogOffset: 0,
      referenceBlock: undefined,
    });
    expect(logs.map(l => l.blockNumber)).toEqual([10, 15, 25]);
    // Blocks 5, 10, 15 are at/below the proven tip; block 25 is unproven and not counted.
    expect(logOffset).toBe(3);
  });

  it('pages until a short page is returned', async () => {
    const fullPage = Array.from({ length: MAX_LOGS_PER_TAG }, (_, i) => logAt(i + 1));
    const shortPage = [logAt(MAX_LOGS_PER_TAG + 1), logAt(MAX_LOGS_PER_TAG + 2)];
    const { node, calls } = fakeNode([fullPage, shortPage]);
    const { logs, logOffset } = await fetchSipaBroadcasterDepositLogs(node, {
      sipaBroadcaster,
      fromBlock: 0,
      provenBlock: 100,
      fromLogOffset: 0,
      referenceBlock: undefined,
    });
    expect(logs).toHaveLength(MAX_LOGS_PER_TAG + 2);
    expect(logOffset).toBe(MAX_LOGS_PER_TAG + 2);
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it('resumes paging at the committed offset instead of re-reading earlier pages', async () => {
    const fullPage = Array.from({ length: MAX_LOGS_PER_TAG }, (_, i) => logAt(i + 1));
    const shortPage = [logAt(MAX_LOGS_PER_TAG + 1), logAt(MAX_LOGS_PER_TAG + 2)];
    const { node, calls } = fakeNode([fullPage, shortPage]);
    const { logs, logOffset } = await fetchSipaBroadcasterDepositLogs(node, {
      sipaBroadcaster,
      fromBlock: MAX_LOGS_PER_TAG,
      provenBlock: 100,
      fromLogOffset: MAX_LOGS_PER_TAG,
      referenceBlock: undefined,
    });
    expect(logs.map(l => l.blockNumber)).toEqual([MAX_LOGS_PER_TAG + 1, MAX_LOGS_PER_TAG + 2]);
    expect(logOffset).toBe(MAX_LOGS_PER_TAG + 2);
    expect(calls).toHaveBeenCalledTimes(1);
    expect(calls).toHaveBeenCalledWith(expect.anything(), 1, undefined);
  });

  it('propagates a reorg error from the reference block guard', async () => {
    const node = {
      getPrivateLogsByTags: jest.fn(() =>
        Promise.reject(new Error('Block not found in the node. This might indicate a reorg has occurred.')),
      ),
    } as unknown as AztecNode;
    await expect(
      fetchSipaBroadcasterDepositLogs(node, {
        sipaBroadcaster,
        fromBlock: 0,
        provenBlock: 10,
        fromLogOffset: 0,
        referenceBlock: undefined,
      }),
    ).rejects.toThrow(/reorg/);
  });
});
