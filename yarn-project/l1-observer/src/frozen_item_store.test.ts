import { describe, expect, it } from '@jest/globals';

import { S3FrozenItemStore, emptyFrozenItemState, parseFrozenItemState } from './frozen_item_store.js';

const LOCATION = { bucket: 'oxide-l1-observer-state-dev', key: 'l1-observer/frozen-items.json' };

describe('S3FrozenItemStore', () => {
  it('starts from an empty state when the object is missing', async () => {
    const send = () => Promise.reject(Object.assign(new Error('missing'), { name: 'NoSuchKey' }));

    await expect(new S3FrozenItemStore(LOCATION, { send }).load()).resolves.toEqual(emptyFrozenItemState());
  });

  it('rejects a state of another schema version', () => {
    const raw = JSON.stringify({ ...emptyFrozenItemState(), schemaVersion: 2 });

    expect(() => parseFrozenItemState(raw, 'test')).toThrow('test is not a version 1 frozen item state');
  });
});
