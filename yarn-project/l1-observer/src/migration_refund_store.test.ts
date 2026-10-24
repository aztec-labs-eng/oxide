import { describe, expect, it } from '@jest/globals';

import {
  S3MigrationRefundStore,
  emptyMigrationRefundState,
  parseMigrationRefundState,
} from './migration_refund_store.js';

const LOCATION = { bucket: 'oxide-l1-observer-state-dev', key: 'l1-observer/migration-refunds.json' };

describe('S3MigrationRefundStore', () => {
  it('starts from an empty state when the object is missing', async () => {
    const send = () => Promise.reject(Object.assign(new Error('missing'), { name: 'NoSuchKey' }));

    await expect(new S3MigrationRefundStore(LOCATION, { send }).load()).resolves.toEqual(emptyMigrationRefundState());
  });

  it('rejects a state of another schema version', () => {
    const raw = JSON.stringify({ ...emptyMigrationRefundState(), schemaVersion: 2 });

    expect(() => parseMigrationRefundState(raw, 'test')).toThrow('test is not a version 1 migration refund state');
  });
});
