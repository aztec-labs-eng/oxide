import {
  ConditionalCheckFailedException,
  DeleteItemCommand,
  type DynamoDBClient,
  PutItemCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import assert from 'node:assert/strict';
import test from 'node:test';

import { L1LeaseLost, L1SenderLock } from './l1_lock.js';
import { RegistrationWindowExpired } from './verification.js';

const SENDER = `0x${'Ab'.repeat(20)}`;

function failed(): Error {
  return new ConditionalCheckFailedException({ message: 'conditional check failed', $metadata: {} });
}

/** One lease row with the condition semantics the lock relies on. */
class FakeTable {
  row?: { holder: string; token: string; expiresAt: number };
  async send(command: unknown): Promise<unknown> {
    if (command instanceof PutItemCommand) {
      const now = Number(command.input.ExpressionAttributeValues![':now'].N);
      if (this.row && this.row.expiresAt >= now) throw failed();
      const item = command.input.Item!;
      assert.equal(item.LockId.S, SENDER.toLowerCase());
      this.row = { holder: item.HolderId.S!, token: item.LeaseToken.S!, expiresAt: Number(item.ExpiresAt.N) };
      return {};
    }
    if (command instanceof UpdateItemCommand) {
      const values = command.input.ExpressionAttributeValues!;
      if (!this.row || this.row.token !== values[':token'].S || this.row.expiresAt < Number(values[':now'].N)) {
        throw failed();
      }
      this.row.expiresAt = Number(values[':expires'].N);
      return {};
    }
    if (command instanceof DeleteItemCommand) {
      if (this.row?.token !== command.input.ExpressionAttributeValues![':token'].S) throw failed();
      this.row = undefined;
      return {};
    }
    throw new Error('unexpected command');
  }
}

function lock(table: FakeTable, holder: string, clock: { now: number }, timings = {}) {
  return new L1SenderLock(
    table as unknown as DynamoDBClient,
    'l1-lock',
    SENDER,
    holder,
    // Each read advances the fake clock, so polling reaches its deadline.
    { leaseMs: 60_000, renewMs: 3_600_000, pollMs: 1, acquireTimeoutMs: 20, ...timings },
    () => clock.now++,
  );
}

test('a second process waits for the lease and gets it once the holder releases', async () => {
  const table = new FakeTable();
  const clock = { now: 1_000_000 };
  const first = lock(table, 'old-task', clock);
  const second = lock(table, 'new-task', clock);
  await first.acquire();
  await assert.rejects(second.acquire(), /timed out waiting/);
  await first.release();
  await second.acquire();
  assert.equal(table.row?.holder, 'new-task');
  await second.release();
});

test('an expired lease is taken over, and the old holder fails before its next send', async () => {
  const table = new FakeTable();
  const clock = { now: 1_000_000 };
  const first = lock(table, 'old-task', clock);
  const second = lock(table, 'new-task', clock);
  await first.acquire();
  await first.assertHeld();
  clock.now += 61_000;
  await second.acquire();
  await assert.rejects(first.assertHeld(), L1LeaseLost);
  // The old holder's release must not delete the new holder's lease.
  await first.release();
  assert.equal(table.row?.holder, 'new-task');
  await second.assertHeld();
  await second.release();
});

test('a lapsed lease nobody took over still counts as lost', async () => {
  const table = new FakeTable();
  const clock = { now: 1_000_000 };
  const only = lock(table, 'task', clock);
  await only.acquire();
  clock.now += 61_000;
  await assert.rejects(only.assertHeld(), L1LeaseLost);
  await only.release();
});

test('waiting past the attestation deadline abandons with RegistrationWindowExpired', async () => {
  const table = new FakeTable();
  const clock = { now: 1_000_000 };
  await lock(table, 'old-task', clock).acquire();
  const second = lock(table, 'new-task', clock, { acquireTimeoutMs: 600_000 });
  await assert.rejects(second.acquire(clock.now + 20), RegistrationWindowExpired);
});

test('a release that fails for another reason does not throw', async () => {
  const table = new FakeTable();
  const clock = { now: 1_000_000 };
  const logged: string[] = [];
  const held = new L1SenderLock(
    table as unknown as DynamoDBClient,
    'l1-lock',
    SENDER,
    'task',
    { renewMs: 3_600_000 },
    () => clock.now,
    message => logged.push(message),
  );
  await held.acquire();
  table.send = async () => {
    throw new Error('throttled');
  };
  await held.release();
  assert.deepEqual(logged, ['L1 sender lease release failed']);
});
