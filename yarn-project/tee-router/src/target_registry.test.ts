import { type AttributeValue, type DynamoDBClient, ScanCommand } from '@aws-sdk/client-dynamodb';
import assert from 'node:assert/strict';
import test from 'node:test';

import { TargetRegistry } from './target_registry.js';

const A = `0x${'a'.repeat(40)}`;
const B = `0x${'b'.repeat(40)}`;
const GEN_A = '11111111-1111-4111-8111-111111111111';
const GEN_B = '22222222-2222-4222-8222-222222222222';

function item(address: string, generation: string, leaseEnd: number, status = 'READY', drainEnd?: number) {
  const value: Record<string, AttributeValue> = {
    TeeAddress: { S: address },
    InstanceId: { S: 'i-123abc' },
    BootGeneration: { S: generation },
    ReleaseId: { S: 'release-one' },
    Ip: { S: '10.82.20.5' },
    Port: { N: '3000' },
    Status: { S: status },
    LeaseExpiresAt: { N: String(leaseEnd) },
  };
  if (drainEnd !== undefined) value.DrainDeadlineAt = { N: String(drainEnd) };
  return value;
}

class FakeDynamo {
  items: Record<string, AttributeValue>[] = [];
  fail = false;
  failOnSecondPage = false;
  pages?: Record<string, AttributeValue>[][];
  commands: ScanCommand[] = [];
  async send(command: ScanCommand) {
    this.commands.push(command);
    if (this.fail) throw new Error('DynamoDB unavailable');
    if (this.pages) {
      const second = command.input.ExclusiveStartKey !== undefined;
      if (second && this.failOnSecondPage) throw new Error('second page unavailable');
      return {
        Items: this.pages[second ? 1 : 0],
        LastEvaluatedKey: second ? undefined : { TeeAddress: { S: 'next' } },
      };
    }
    return { Items: this.items };
  }
}

function setup() {
  let now = 1_000_000;
  const db = new FakeDynamo();
  const registry = new TargetRegistry(db as unknown as DynamoDBClient, 'registry', 1_000, 3_000, undefined, () => now);
  return {
    db,
    registry,
    advance(ms: number) {
      now += ms;
    },
    now: () => now,
  };
}

test('dead enclave stops routing when its lease expires even without a successful poll', async () => {
  const f = setup();
  f.db.items = [item(A, GEN_A, f.now() + 2_000)];
  await f.registry.refresh();
  assert.equal(f.registry.routable().length, 1);
  f.db.fail = true;
  await assert.rejects(f.registry.refresh());
  f.advance(2_000);
  assert.deepEqual(f.registry.routable(), []);
  assert.equal(f.registry.resolve(A), undefined);
});

test('restart at the same IP replaces the identity rather than routing a pinned old key', async () => {
  const f = setup();
  f.db.items = [item(A, GEN_A, f.now() + 30_000)];
  await f.registry.refresh();
  f.db.items = [item(B, GEN_B, f.now() + 30_000)];
  await f.registry.refresh();
  assert.equal(f.registry.resolve(A), undefined);
  assert.equal(f.registry.resolve(B)?.ip, '10.82.20.5');
  assert.deepEqual(
    f.registry.routable().map(t => t.teeAddress),
    [B],
  );
});

test('missed polls cannot keep a stale fleet view routable', async () => {
  const f = setup();
  f.db.items = [item(A, GEN_A, f.now() + 30_000)];
  await f.registry.refresh();
  f.db.fail = true;
  f.advance(2_999);
  assert.equal(f.registry.ready(), true);
  f.advance(1);
  assert.equal(f.registry.ready(), false);
  assert.deepEqual(f.registry.routable(), []);
  assert.equal(f.registry.resolve(A), undefined);
  f.db.fail = false;
  await f.registry.refresh();
  assert.equal(f.registry.ready(), true);
});

test('draining excludes new attestation but serves pinned calls until deadline and live lease', async () => {
  const f = setup();
  f.db.items = [item(A, GEN_A, f.now() + 10_000, 'DRAINING', f.now() + 5_000)];
  await f.registry.refresh();
  assert.deepEqual(f.registry.routable(), []);
  assert.equal(f.registry.resolve(A)?.teeAddress, A);
  f.advance(5_000);
  assert.equal(f.registry.resolve(A), undefined);
  f.db.items = [item(A, GEN_A, f.now() + 1_000, 'DRAINING', f.now() + 10_000)];
  await f.registry.refresh();
  f.advance(1_000);
  assert.equal(f.registry.resolve(A), undefined);
});

test('partial, malformed, and expired DynamoDB rows never enter the fleet', async () => {
  const f = setup();
  f.db.items = [item(A, GEN_A, f.now() - 1), { TeeAddress: { S: B } }, item(B, GEN_B, f.now() + 10_000, 'DRAINING')];
  await f.registry.refresh();
  assert.deepEqual(f.registry.all(), []);
  assert.equal(f.db.commands[0]?.input.ConsistentRead, true);
});

test('a failed later scan page cannot publish a partial fleet', async () => {
  const f = setup();
  f.db.items = [item(A, GEN_A, f.now() + 30_000)];
  await f.registry.refresh();
  f.db.pages = [[item(B, GEN_B, f.now() + 30_000)], []];
  f.db.failOnSecondPage = true;
  await assert.rejects(f.registry.refresh());
  assert.deepEqual(
    f.registry.routable().map(target => target.teeAddress),
    [A],
  );
  f.advance(3_000);
  assert.deepEqual(f.registry.routable(), []);
});
