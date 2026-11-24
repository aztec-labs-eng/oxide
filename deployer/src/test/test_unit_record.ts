import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { bridgeUnit } from '../bridge/bridge_receipt.js';
import { stringField } from '../lib/commands.js';
import {
  type Requires,
  type Store,
  type UnitSpec,
  canonicalSha256,
  dependency,
  parseRevisionRef,
  planRevision,
  publishRevision,
  readCurrent,
  readRecord,
  readRequired,
  rememberPointers,
  requireSatisfied,
  s3Store,
  unchangedRevision,
  unitDirectory,
} from '../lib/unit_record.js';
import { type TestCatalog, addBridge, fakeAws, memoryStore, portal } from './fixtures.js';

type Json = Record<string, unknown>;

// A unit anchored on a bridge, with one fixed value of its own and a timestamp that is only evidence.
const testUnit: UnitSpec<Json> = {
  kind: 'relayer',
  stages: ['deployed', 'verified'],
  anchoredBy: ['bridge'],
  fixed: body => ({ name: body.name }),
  facts: ({ checkedAt: _checkedAt, ...facts }) => facts,
  parseBody: r => ({ ...r, name: stringField(r.name, 'name') }),
};

function fixture() {
  const store = memoryStore();
  const bridge = addBridge(store, 'brg-v1');
  const record = store.read(bridge.ref.path);
  const requires = { bridge: dependency('exact', bridge.ref, record as never) };
  const candidate = (values: Json = {}) => ({
    stage: 'deployed',
    requires,
    name: 'one',
    value: 1,
    checkedAt: new Date().toISOString(),
    ...values,
  });
  return { store, bridge, requires, candidate };
}

const pointer = (store: TestCatalog) => store.pointer(unitDirectory('relayer', 'rly-v1'))?.ref;

test('a first revision publishes once, and a rerun that changes only evidence publishes nothing', () => {
  const { store, candidate } = fixture();
  const first = publishRevision(store, testUnit, 'rly-v1', candidate());
  assert.equal(first.published, true);
  assert.deepEqual(pointer(store), first.ref);
  assert.match(first.ref.path, /^oxide-poc\/dev\/deployments\/relayer\/rly-v1\/[a-f0-9]{64}\.json$/);
  const stored = store.read(first.ref.path);
  assert.deepEqual(Object.keys(stored).slice(0, 7), [
    'kind',
    'id',
    'environment',
    'stage',
    'anchorSha256',
    'previous',
    'requires',
  ]);
  assert.equal(stored.kind, 'relayer');
  assert.equal(stored.id, 'rly-v1');
  assert.equal(stored.previous, null);

  const count = store.keys().length;
  const again = publishRevision(store, testUnit, 'rly-v1', candidate({ checkedAt: '2026-10-02T00:00:00.000Z' }));
  assert.equal(again.published, false);
  assert.deepEqual(again.ref, first.ref);
  assert.equal(store.keys().length, count);

  const changed = publishRevision(store, testUnit, 'rly-v1', candidate({ value: 2 }));
  assert.equal(changed.published, true);
  assert.deepEqual(changed.record.previous, first.ref);
  assert.equal(changed.record.anchorSha256, first.record.anchorSha256);
  assert.deepEqual(pointer(store), changed.ref);
  // A new stage is a new revision even when the facts are the same.
  const verified = publishRevision(store, testUnit, 'rly-v1', candidate({ value: 2, stage: 'verified' }));
  assert.equal(verified.published, true);
  assert.deepEqual(readCurrent(store, testUnit, 'rly-v1')?.record.stage, 'verified');
});

test('the unchanged check gives the current revision only when a publication would write nothing', () => {
  const { store, candidate } = fixture();
  assert.equal(unchangedRevision(store, testUnit, 'rly-v1', candidate()), undefined, 'a unit without a revision');
  const first = publishRevision(store, testUnit, 'rly-v1', candidate());
  const keys = store.keys();
  assert.deepEqual(unchangedRevision(store, testUnit, 'rly-v1', candidate({ checkedAt: 'later' })), first.ref);
  assert.equal(unchangedRevision(store, testUnit, 'rly-v1', candidate({ value: 2 })), undefined, 'a changed fact');
  assert.equal(unchangedRevision(store, testUnit, 'rly-v1', candidate({ stage: 'verified' })), undefined, 'a stage');
  assert.throws(() => unchangedRevision(store, testUnit, 'rly-v1', candidate({ name: 'two' })), /name is fixed/);
  assert.deepEqual(store.keys(), keys, 'the check writes nothing');
});

test('a command sees its own pointer move, and cannot overwrite the move of another writer', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-pointer-test-'));
  const environment = { ...process.env };
  const forget = rememberPointers();
  t.after(() => {
    forget();
    process.env = environment;
    rmSync(directory, { recursive: true, force: true });
  });
  const catalog = fakeAws(directory);
  Object.assign(process.env, catalog.env);
  const store = s3Store('oxide-releases-dev-test', 'dev');
  const unit = unitDirectory('relayer', 'rly-v1');
  const [first, second, third] = [1, 2, 3].map(revision => catalog.add(unit, { revision }));
  catalog.setCurrent(unit, first!);
  const read = store.pointer(unit)!;
  assert.deepEqual(read.ref, first);
  store.movePointer(unit, second!, read);
  const moved = store.pointer(unit)!;
  assert.deepEqual(moved.ref, second, 'the read after a move of this command');
  catalog.setCurrent(unit, third!);
  assert.throws(() => store.movePointer(unit, first!, moved), /PreconditionFailed/);
  assert.deepEqual(catalog.pointer(unit)?.ref, third, 'the move of the other writer stays');
  assert.deepEqual(store.pointer(unit)?.ref, third, 'the read after a refused move');
});

test('catalog listing returns environment-relative keys under the requested prefix', () => {
  const store = memoryStore();
  const a = store.add('deployments/relayer/rly-a', { value: 1 });
  store.setCurrent('deployments/relayer/rly-a', a);
  store.add('deployments/bridge/brg-a', { value: 2 });
  assert.deepEqual(store.list('deployments/relayer/'), [
    a.path.slice('oxide-poc/dev/'.length),
    'deployments/relayer/rly-a/current.json',
  ].sort());
});

test('an ID keeps its anchor: its own fixed values and the identity of what it is anchored on', () => {
  const { store, candidate, bridge } = fixture();
  publishRevision(store, testUnit, 'rly-v1', candidate());
  assert.throws(
    () => publishRevision(store, testUnit, 'rly-v1', candidate({ name: 'two' })),
    /name is fixed for rly-v1; a new value needs a new relayer ID/,
  );
  const other = addBridge(store, 'brg-v2', { workspace: 'dev__brg-v2' });
  const otherBridge = { bridge: dependency('exact', other.ref, store.read(other.ref.path) as never) };
  assert.throws(
    () => publishRevision(store, testUnit, 'rly-v1', candidate({ requires: otherBridge })),
    /bridge is fixed for rly-v1/,
  );
  // Another bridge revision of the same bridge keeps the anchor.
  const revision = store.addRecord(
    bridgeUnit,
    'brg-v1',
    { ...store.read(bridge.ref.path), stage: 'verified', requires: store.read(bridge.ref.path).requires as Requires, proverSubsidy: `0x${'8'.repeat(40)}` },
    { previous: bridge.ref },
  );
  const moved = { bridge: dependency('exact', revision, store.read(revision.path) as never) };
  assert.equal(publishRevision(store, testUnit, 'rly-v1', candidate({ requires: moved })).published, true);
});

function pointerRef(store: Store) {
  return store.pointer(unitDirectory('bridge', 'brg-v1'))!.ref;
}

test('a revision is refused when the unit moved since preparation or while publishing', () => {
  const { store, candidate } = fixture();
  assert.throws(
    () => publishRevision(store, testUnit, 'rly-v1', candidate(), { expected: pointerRef(store) }),
    /rly-v1 moved since preparation/,
  );
  const first = publishRevision(store, testUnit, 'rly-v1', candidate(), { expected: null });
  assert.throws(
    () => publishRevision(store, testUnit, 'rly-v1', candidate({ value: 2 }), { expected: null }),
    /rly-v1 moved since preparation/,
  );
  assert.equal(
    publishRevision(store, testUnit, 'rly-v1', candidate({ value: 2 }), { expected: first.ref }).published,
    true,
  );
  // A pointer that another run moved after it was read is not overwritten.
  const stale: Store = {
    ...store,
    pointer: directory => {
      const current = store.pointer(directory);
      return current && { ...current, etag: '"stale"' };
    },
  };
  assert.throws(() => publishRevision(stale, testUnit, 'rly-v1', candidate({ value: 3 })), /PreconditionFailed/);
});

test('carry keeps fields from the current revision, after the anchor is checked on the candidate', () => {
  const { store, candidate } = fixture();
  publishRevision(store, testUnit, 'rly-v1', candidate({ firstSeen: 'monday' }));
  const next = publishRevision(store, testUnit, 'rly-v1', candidate({ value: 2, firstSeen: 'tuesday' }), {
    carry: (current, values) => ({ ...values, firstSeen: current.record.firstSeen }),
  });
  assert.equal(next.record.firstSeen, 'monday');
  assert.throws(
    () =>
      planRevision(store, testUnit, 'rly-v1', candidate({ name: 'two' }), {
        carry: current => ({ ...current.record, stage: 'deployed' }),
      }),
    /name is fixed/,
  );
});

test('records and references are checked against their kind, environment, path and anchor', () => {
  const { store, candidate, bridge } = fixture();
  const { ref } = publishRevision(store, testUnit, 'rly-v1', candidate());
  assert.equal(readRecord(store, testUnit, ref).id, 'rly-v1');
  assert.throws(() => readRecord(store, bridgeUnit, ref), /wrong component/);
  assert.throws(() => readRecord(store, testUnit, bridge.ref), /wrong component/);
  const plan = store.add('deployments/relayer/rly-v1/plans/runtime', { stage: 'deployed' });
  assert.throws(() => readRecord(store, testUnit, plan), /not a relayer revision/);
  const value = store.read(ref.path);
  const tampered = store.add('deployments/relayer/rly-v1', { ...value, name: 'two' });
  assert.throws(() => readRecord(store, testUnit, tampered), /anchorSha256 differs from its fixed values/);
  const elsewhere = store.add('deployments/relayer/rly-v2', value);
  assert.throws(() => readRecord(store, testUnit, elsewhere), /revision path disagrees with its content/);
  const empty = memoryStore('dev');
  assert.throws(
    () => parseRevisionRef({ ...ref, path: ref.path.replace('/dev/', '/staging/') }, 'dev', 'relayer'),
    /wrong environment/,
  );
  assert.throws(() => readRecord(empty, testUnit, ref), /missing/);
  const wrongKind = store.add('deployments/relayer/rly-v1', { ...value, kind: 'fleet' });
  assert.throws(() => readRecord(store, testUnit, wrongKind), /not a relayer record/);
});

test('a dependency takes its environment from the deployment, not the catalog path', () => {
  const previous = process.env.TARGET_ENVIRONMENT;
  // sky-staging's catalog prefix is skyportal/staging/: its second path segment is not the environment name.
  process.env.TARGET_ENVIRONMENT = 'sky-staging';
  try {
    const anchorSha256 = 'a'.repeat(64);
    const upstream = { kind: 'bridge', id: 'brg-v1', anchorSha256 } as never;
    const sha256 = 'b'.repeat(64);
    const ref = { path: `skyportal/staging/deployments/bridge/brg-v1/${sha256}.json`, sha256 };
    assert.equal(dependency('identity', ref, upstream).ref, ref);
    const elsewhere = { path: `oxide-poc/dev/deployments/bridge/brg-v1/${sha256}.json`, sha256 };
    assert.throws(() => dependency('identity', elsewhere, upstream), /not a revision of brg-v1/);
  } finally {
    if (previous === undefined) delete process.env.TARGET_ENVIRONMENT;
    else process.env.TARGET_ENVIRONMENT = previous;
  }
});

test('a dependency names a revision of its unit and the identity it had', () => {
  const { store, candidate, bridge } = fixture();
  const record = store.read(bridge.ref.path);
  assert.throws(
    () => dependency('exact', bridge.ref, { ...record, id: 'brg-v2' } as never),
    /not a revision of brg-v2/,
  );
  const { ref } = publishRevision(store, testUnit, 'rly-v1', candidate());
  const value = readRecord(store, testUnit, ref);
  assert.equal(readRequired(store, bridgeUnit, value.requires, 'bridge').id, 'brg-v1');
  assert.throws(
    () =>
      readRequired(
        store,
        bridgeUnit,
        { bridge: { ...value.requires.bridge!, anchorSha256: 'f'.repeat(64) } },
        'bridge',
      ),
    /recorded another identity/,
  );
  const badRef = store.add('deployments/relayer/rly-v1', {
    ...store.read(ref.path),
    requires: { bridge: { ...value.requires.bridge, id: 'brg-v2' } },
  });
  assert.throws(() => readRecord(store, testUnit, badRef), /requires.bridge.ref is not a revision of brg-v2/);
});

test('an exact dependency is satisfied by its revision alone, an identity one by any revision of its unit', () => {
  const { store, bridge } = fixture();
  const record = store.read(bridge.ref.path) as never;
  const revision = store.addRecord(
    bridgeUnit,
    'brg-v1',
    { ...store.read(bridge.ref.path), stage: 'verified', requires: store.read(bridge.ref.path).requires as Requires, proverSubsidy: `0x${'8'.repeat(40)}` },
    { previous: bridge.ref },
  );
  const revised = store.read(revision.path) as never;
  const other = addBridge(store, 'brg-v2', { workspace: 'dev__brg-v2' });
  const exact = dependency('exact', bridge.ref, record);
  const identity = dependency('identity', bridge.ref, record);
  requireSatisfied(exact, bridge.ref, record, 'exact');
  assert.throws(() => requireSatisfied(exact, revision, revised, 'exact moved'), /exact moved/);
  requireSatisfied(identity, bridge.ref, record, 'identity');
  requireSatisfied(identity, revision, revised, 'identity revision');
  assert.throws(
    () => requireSatisfied(identity, other.ref, store.read(other.ref.path) as never, 'other bridge'),
    /other bridge/,
  );
  assert.throws(() => requireSatisfied(undefined, bridge.ref, record, 'missing'), /missing/);
});

test('the canonical hash ignores key order and hex case', () => {
  assert.equal(
    canonicalSha256({ a: portal, b: [1, { c: null }] }),
    canonicalSha256({ b: [1, { c: null }], a: portal.toUpperCase().replace('0X', '0x') }),
  );
  assert.notEqual(canonicalSha256({ a: 1 }), canonicalSha256({ a: 2 }));
});
