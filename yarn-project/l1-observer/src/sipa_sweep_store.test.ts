import { describe, expect, it } from '@jest/globals';
import type { Address } from 'viem';

import { S3SipaSweepStore, type SipaSweepState, emptySipaSweepState, parseSipaSweepState } from './sipa_sweep_store.js';

const LOCATION = { bucket: 'oxide-l1-observer-state-dev', key: 'l1-observer/sipa-sweeps.json' };

describe('S3SipaSweepStore', () => {
  it('starts from an empty state when the object is missing', async () => {
    const store = new S3SipaSweepStore(LOCATION, fakeS3(undefined));

    await expect(store.load()).resolves.toEqual(emptySipaSweepState());
  });

  it('round-trips the state through the object', async () => {
    const s3 = fakeS3(undefined);
    const store = new S3SipaSweepStore(LOCATION, s3);
    const state: SipaSweepState = {
      schemaVersion: 1,
      cursorByBroadcaster: { '0xabc': 12 },
      processedTxs: { '0x01': 13 },
      rows: [
        {
          label: 'v1',
          sipa: '0x1' as Address,
          token: '0x2' as Address,
          firstSeen: 5,
          l2TxHash: '0x01',
          depositFee: '3',
          status: 'dust',
        },
      ],
    };

    await store.save(state);

    expect(s3.writes).toEqual([{ Bucket: LOCATION.bucket, Key: LOCATION.key, ContentType: 'application/json' }]);
    await expect(store.load()).resolves.toEqual(state);
  });

  it('gives a status to a row stored before the status field', () => {
    const base = { label: 'v1', sipa: '0x1', token: '0x2', firstSeen: 5, l2TxHash: '0x01', depositFee: '3' };
    const raw = JSON.stringify({
      schemaVersion: 1,
      cursorByBroadcaster: {},
      processedTxs: {},
      rows: [{ ...base, unfunded: true }, base],
    });

    expect(parseSipaSweepState(raw, 'test').rows).toEqual([
      { ...base, status: 'unfunded' },
      { ...base, status: 'sweepable' },
    ]);
  });
});

function fakeS3(initial: string | undefined) {
  let body = initial;
  const writes: { Bucket?: string; Key?: string; ContentType?: string }[] = [];
  return {
    writes,
    send: (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      if (command.constructor.name === 'PutObjectCommand') {
        const { Bucket, Key, ContentType, Body } = command.input as Record<string, string>;
        writes.push({ Bucket, Key, ContentType });
        body = Body;
        return Promise.resolve({});
      }
      if (body === undefined) {
        return Promise.reject(Object.assign(new Error('missing'), { name: 'NoSuchKey' }));
      }
      const value = body;
      return Promise.resolve({ Body: { transformToString: () => Promise.resolve(value) } });
    },
  };
}
