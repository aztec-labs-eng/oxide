import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bridgeUnit } from '../core_receipt.js';
import { stringField } from '../lib/commands.js';
import { canonicalSha256, dependency, parseRevisionRef, planRevision, publishRevision, readCurrent, readRecord,
  readRequired, requireSatisfied, unitDirectory, type Store, type UnitSpec } from '../unit_record.js';
import { addCore, memoryStore, portal, type TestCatalog } from './fixtures.js';

type Json = Record<string, unknown>;

// A unit anchored on a bridge, with one fixed value of its own and a timestamp that is only evidence.
const testUnit: UnitSpec<Json> = {
  kind: 'relayer',
  stages: ['deployed', 'verified'],
  anchoredBy: ['core'],
  fixed: body => ({ name: body.name }),
  facts: ({ checkedAt: _checkedAt, ...facts }) => facts,
  parseBody: r => ({ ...r, name: stringField(r.name, 'name') }),
};

function fixture() {
  const store = memoryStore();
  const core = addCore(store, 'brg-001');
  const record = store.read(core.ref.path);
  const requires = { core: dependency('exact', core.ref, record as never) };
  const candidate = (values: Json = {}) => ({ stage: 'deployed', requires, name: 'one', value: 1,
    checkedAt: new Date().toISOString(), ...values });
  return { store, core, requires, candidate };
}

const pointer = (store: TestCatalog) => store.pointer(unitDirectory('relayer', 'rly-001'))?.ref;

test('a first revision publishes once, and a rerun that changes only evidence publishes nothing', () => {
  const { store, candidate } = fixture();
  const first = publishRevision(store, testUnit, 'rly-001', candidate());
  assert.equal(first.published, true);
  assert.deepEqual(pointer(store), first.ref);
  assert.match(first.ref.path, /^oxide-poc\/dev\/deployments\/relayer\/rly-001\/[a-f0-9]{64}\.json$/);
  const stored = store.read(first.ref.path);
  assert.deepEqual(Object.keys(stored).slice(0, 7),
    ['kind', 'id', 'environment', 'stage', 'anchorSha256', 'previous', 'requires']);
  assert.equal(stored.kind, 'relayer');
  assert.equal(stored.id, 'rly-001');
  assert.equal(stored.previous, null);

  const count = store.keys().length;
  const again = publishRevision(store, testUnit, 'rly-001', candidate({ checkedAt: '2026-10-02T00:00:00.000Z' }));
  assert.equal(again.published, false);
  assert.deepEqual(again.ref, first.ref);
  assert.equal(store.keys().length, count);

  const changed = publishRevision(store, testUnit, 'rly-001', candidate({ value: 2 }));
  assert.equal(changed.published, true);
  assert.deepEqual(changed.record.previous, first.ref);
  assert.equal(changed.record.anchorSha256, first.record.anchorSha256);
  assert.deepEqual(pointer(store), changed.ref);
  // A new stage is a new revision even when the facts are the same.
  const verified = publishRevision(store, testUnit, 'rly-001', candidate({ value: 2, stage: 'verified' }));
  assert.equal(verified.published, true);
  assert.deepEqual(readCurrent(store, testUnit, 'rly-001')?.record.stage, 'verified');
});

test('an ID keeps its anchor: its own fixed values and the identity of what it is anchored on', () => {
  const { store, candidate, core } = fixture();
  publishRevision(store, testUnit, 'rly-001', candidate());
  assert.throws(() => publishRevision(store, testUnit, 'rly-001', candidate({ name: 'two' })),
    /name is fixed for rly-001; a new value needs a new relayer ID/);
  const other = addCore(store, 'brg-002', { workspace: 'dev__brg-002' });
  const otherBridge = { core: dependency('exact', other.ref, store.read(other.ref.path) as never) };
  assert.throws(() => publishRevision(store, testUnit, 'rly-001', candidate({ requires: otherBridge })),
    /core is fixed for rly-001/);
  // Another core revision of the same bridge keeps the anchor.
  const revision = store.addRecord(bridgeUnit, 'brg-001', { ...store.read(core.ref.path), stage: 'core', requires: {},
    proverSubsidy: `0x${'8'.repeat(40)}` }, { previous: core.ref });
  const moved = { core: dependency('exact', revision, store.read(revision.path) as never) };
  assert.equal(publishRevision(store, testUnit, 'rly-001', candidate({ requires: moved })).published, true);
});

function pointerRef(store: Store) {
  return store.pointer(unitDirectory('bridge', 'brg-001'))!.ref;
}

test('a revision is refused when the unit moved since preparation or while publishing', () => {
  const { store, candidate } = fixture();
  assert.throws(() => publishRevision(store, testUnit, 'rly-001', candidate(), { expected: pointerRef(store) }),
    /rly-001 moved since preparation/);
  const first = publishRevision(store, testUnit, 'rly-001', candidate(), { expected: null });
  assert.throws(() => publishRevision(store, testUnit, 'rly-001', candidate({ value: 2 }), { expected: null }),
    /rly-001 moved since preparation/);
  assert.equal(publishRevision(store, testUnit, 'rly-001', candidate({ value: 2 }), { expected: first.ref }).published,
    true);
  // A pointer that another run moved after it was read is not overwritten.
  const stale: Store = { ...store, pointer: directory => {
    const current = store.pointer(directory);
    return current && { ...current, etag: '"stale"' };
  } };
  assert.throws(() => publishRevision(stale, testUnit, 'rly-001', candidate({ value: 3 })), /PreconditionFailed/);
});

test('carry keeps fields from the current revision, after the anchor is checked on the candidate', () => {
  const { store, candidate } = fixture();
  publishRevision(store, testUnit, 'rly-001', candidate({ firstSeen: 'monday' }));
  const next = publishRevision(store, testUnit, 'rly-001', candidate({ value: 2, firstSeen: 'tuesday' }),
    { carry: (current, values) => ({ ...values, firstSeen: current.record.firstSeen }) });
  assert.equal(next.record.firstSeen, 'monday');
  assert.throws(() => planRevision(store, testUnit, 'rly-001', candidate({ name: 'two' }),
    { carry: current => ({ ...current.record, stage: 'deployed' }) }), /name is fixed/);
});

test('records and references are checked against their kind, environment, path and anchor', () => {
  const { store, candidate, core } = fixture();
  const { ref } = publishRevision(store, testUnit, 'rly-001', candidate());
  assert.equal(readRecord(store, testUnit, ref).id, 'rly-001');
  assert.throws(() => readRecord(store, bridgeUnit, ref), /wrong component/);
  assert.throws(() => readRecord(store, testUnit, core.ref), /wrong component/);
  const plan = store.add('deployments/relayer/rly-001/plans/runtime', { stage: 'deployed' });
  assert.throws(() => readRecord(store, testUnit, plan), /not a relayer revision/);
  const value = store.read(ref.path);
  const tampered = store.add('deployments/relayer/rly-001', { ...value, name: 'two' });
  assert.throws(() => readRecord(store, testUnit, tampered), /anchorSha256 differs from its fixed values/);
  const elsewhere = store.add('deployments/relayer/rly-002', value);
  assert.throws(() => readRecord(store, testUnit, elsewhere), /revision path disagrees with its content/);
  const staging = memoryStore('staging');
  assert.throws(() => parseRevisionRef(ref, 'staging', 'relayer'), /wrong environment/);
  assert.throws(() => readRecord(staging, testUnit, { ...ref, path: ref.path.replace('/dev/', '/staging/') }),
    /missing/);
  const wrongKind = store.add('deployments/relayer/rly-001', { ...value, kind: 'fleet' });
  assert.throws(() => readRecord(store, testUnit, wrongKind), /not a relayer record/);
});

test('a dependency names a revision of its unit and the identity it had', () => {
  const { store, candidate, core } = fixture();
  const record = store.read(core.ref.path);
  assert.throws(() => dependency('exact', core.ref, { ...record, id: 'brg-002' } as never), /not a revision of brg-002/);
  const { ref } = publishRevision(store, testUnit, 'rly-001', candidate());
  const value = readRecord(store, testUnit, ref);
  assert.equal(readRequired(store, bridgeUnit, value.requires, 'core').id, 'brg-001');
  assert.throws(() => readRequired(store, bridgeUnit, { core: { ...value.requires.core!, anchorSha256: 'f'.repeat(64) } },
    'core'), /recorded another identity/);
  const badRef = store.add('deployments/relayer/rly-001', { ...store.read(ref.path),
    requires: { core: { ...value.requires.core, id: 'brg-002' } } });
  assert.throws(() => readRecord(store, testUnit, badRef), /requires.core.ref is not a revision of brg-002/);
});

test('an exact dependency is satisfied by its revision alone, an identity one by any revision of its unit', () => {
  const { store, core } = fixture();
  const record = store.read(core.ref.path) as never;
  const revision = store.addRecord(bridgeUnit, 'brg-001', { ...store.read(core.ref.path), stage: 'core', requires: {},
    proverSubsidy: `0x${'8'.repeat(40)}` }, { previous: core.ref });
  const revised = store.read(revision.path) as never;
  const other = addCore(store, 'brg-002', { workspace: 'dev__brg-002' });
  const exact = dependency('exact', core.ref, record);
  const identity = dependency('identity', core.ref, record);
  requireSatisfied(exact, core.ref, record, 'exact');
  assert.throws(() => requireSatisfied(exact, revision, revised, 'exact moved'), /exact moved/);
  requireSatisfied(identity, core.ref, record, 'identity');
  requireSatisfied(identity, revision, revised, 'identity revision');
  assert.throws(() => requireSatisfied(identity, other.ref, store.read(other.ref.path) as never, 'other bridge'),
    /other bridge/);
  assert.throws(() => requireSatisfied(undefined, core.ref, record, 'missing'), /missing/);
});

test('the canonical hash ignores key order and hex case', () => {
  assert.equal(canonicalSha256({ a: portal, b: [1, { c: null }] }),
    canonicalSha256({ b: [1, { c: null }], a: portal.toUpperCase().replace('0X', '0x') }));
  assert.notEqual(canonicalSha256({ a: 1 }), canonicalSha256({ a: 2 }));
});
