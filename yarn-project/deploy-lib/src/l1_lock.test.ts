import { DeleteItemCommand, type DynamoDBClient, PutItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { describe, expect, it } from '@jest/globals';

import { L1Lock } from './l1_lock.js';

/** In-memory table implementing the exact condition semantics the lock relies on. */
class FakeDdb {
  readonly items = new Map<string, { holder: string; expiresAt: number }>();
  renews = 0;

  send(cmd: unknown): Promise<unknown> {
    if (cmd instanceof PutItemCommand) {
      const key = cmd.input.Item!.LockId.S!;
      const now = Number(cmd.input.ExpressionAttributeValues![':now'].N);
      const existing = this.items.get(key);
      if (existing && existing.expiresAt >= now) {
        return Promise.reject(conditionalCheckFailed());
      }
      this.items.set(key, { holder: cmd.input.Item!.HolderId.S!, expiresAt: Number(cmd.input.Item!.ExpiresAt.N) });
      return Promise.resolve({});
    }
    if (cmd instanceof UpdateItemCommand) {
      const item = this.items.get(cmd.input.Key!.LockId.S!);
      if (!item || item.holder !== cmd.input.ExpressionAttributeValues![':me'].S) {
        return Promise.reject(conditionalCheckFailed());
      }
      item.expiresAt = Number(cmd.input.ExpressionAttributeValues![':exp'].N);
      this.renews++;
      return Promise.resolve({});
    }
    if (cmd instanceof DeleteItemCommand) {
      const key = cmd.input.Key!.LockId.S!;
      if (this.items.get(key)?.holder !== cmd.input.ExpressionAttributeValues![':me'].S) {
        return Promise.reject(conditionalCheckFailed());
      }
      this.items.delete(key);
      return Promise.resolve({});
    }
    return Promise.reject(new Error('unexpected command'));
  }
}

function conditionalCheckFailed(): Error {
  const err = new Error('conditional check failed');
  err.name = 'ConditionalCheckFailedException';
  return err;
}

const SENDER = '0xAbC0000000000000000000000000000000000001';

function makeLock(fake: FakeDdb, holder: string, timings?: ConstructorParameters<typeof L1Lock>[3]) {
  return new L1Lock(fake as unknown as DynamoDBClient, 'lock-table', holder, {
    leaseSeconds: 60,
    renewMs: 60_000,
    pollMs: 5,
    acquireTimeoutMs: 50,
    ...timings,
  });
}

describe('L1Lock', () => {
  it('acquires a free lock keyed by lowercased sender and releases it', async () => {
    const fake = new FakeDdb();
    const lock = makeLock(fake, 'a');
    await lock.acquire(SENDER);
    expect(fake.items.get(SENDER.toLowerCase())?.holder).toBe('a');
    await lock.release();
    expect(fake.items.size).toBe(0);
  });

  it('times out while another holder keeps a live lease on the same sender', async () => {
    const fake = new FakeDdb();
    const a = makeLock(fake, 'a');
    await a.acquire(SENDER);
    const b = makeLock(fake, 'b');
    await expect(b.acquire(SENDER)).rejects.toThrow('Timed out waiting for lock');
    expect(fake.items.get(SENDER.toLowerCase())?.holder).toBe('a');
    await a.release();
  });

  it('does not contend across different senders', async () => {
    const fake = new FakeDdb();
    const a = makeLock(fake, 'a');
    await a.acquire(SENDER);
    const b = makeLock(fake, 'b');
    await b.acquire('0xdef0000000000000000000000000000000000002');
    expect(fake.items.size).toBe(2);
    await a.release();
    await b.release();
  });

  it('takes over an expired lease', async () => {
    const fake = new FakeDdb();
    const a = makeLock(fake, 'a', { leaseSeconds: -1 });
    await a.acquire(SENDER);
    const b = makeLock(fake, 'b');
    await b.acquire(SENDER);
    expect(fake.items.get(SENDER.toLowerCase())?.holder).toBe('b');
    // The dead holder's late release must not clobber the new lease.
    await a.release();
    expect(fake.items.get(SENDER.toLowerCase())?.holder).toBe('b');
    await b.release();
  });

  it('renews its own lease while held', async () => {
    const fake = new FakeDdb();
    const lock = makeLock(fake, 'a', { renewMs: 5 });
    await lock.acquire(SENDER);
    await new Promise(r => setTimeout(r, 30));
    expect(fake.renews).toBeGreaterThan(0);
    expect(fake.items.get(SENDER.toLowerCase())?.holder).toBe('a');
    await lock.release();
  });
});
