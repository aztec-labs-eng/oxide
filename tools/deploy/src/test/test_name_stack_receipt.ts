import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nameStackUnit } from '../name_stack_catalog.js';
import { currentProvisioned, lastActivated, readNameStackCurrent } from '../name_stack_receipt.js';
import { planRevision, publishRevision, unitDirectory } from '../unit_record.js';
import { addChannel, addCore, dependsOn, hex, memoryStore, portal } from './fixtures.js';

type Json = Record<string, unknown>;

const choices = { owner: portal, domainOwner: portal, initialBeneficiary: portal,
  depositFee: '1', registrationMin: '100', registrationFee: '20', registrationDepositFee: '10',
  metadataUpdateFee: '5' };
const pin = { circuitSha256: 'c'.repeat(64), vkSha256: 'd'.repeat(64), verifierSha256: 'e'.repeat(64) };
const resolver = hex('5', 40);

function fixture() {
  const store = memoryStore();
  const { ref: coreRef } = addCore(store, 'brg-008');
  const channelRef = addChannel(store, 'chn-008');
  const requires = { core: dependsOn(store, 'identity', coreRef), channel: dependsOn(store, 'identity', channelRef) };
  // An activation names its relayer by identity; nothing here reads the relayer's record.
  const relayerRef = store.add(unitDirectory('relayer', 'rly-008'),
    { kind: 'relayer', id: 'rly-008', anchorSha256: 'b'.repeat(64) });
  const provisioned = (values: Json = {}) => ({ stage: 'provisioned', requires, contractChoices: choices,
    resolverPin: pin, contracts: { portalAddress: portal, resolverAddress: resolver },
    accountFactoryPins: { factory: hex('8', 40) }, observed: { resolverPointer: hex('0', 40) },
    runtime: { watcher_instance_id: 'i-1' }, ...values });
  const activated = (provisionedRef: { path: string; sha256: string }, values: Json = {}) => ({ stage: 'activated',
    requires: { ...requires, relayer: dependsOn(store, 'identity', relayerRef) }, provisioned: provisionedRef,
    contractChoices: choices, resolverPin: pin, resolverPointer: resolver, resolverTxHash: hex('a', 64), ...values });
  return { store, provisioned, activated };
}

test('the provisioned record behind the current revision is itself or the one an activation names', () => {
  const { store, provisioned, activated } = fixture();
  const first = store.addRecord(nameStackUnit, 'ns-008', provisioned());
  assert.equal(currentProvisioned(store, readNameStackCurrent(store, 'ns-008')!).previous, null);
  const activation = store.addRecord(nameStackUnit, 'ns-008', activated(first), { previous: first });
  const behind = currentProvisioned(store, readNameStackCurrent(store, 'ns-008')!);
  assert.equal(behind.stage, 'provisioned');
  assert.deepEqual(behind.runtime, { watcher_instance_id: 'i-1' });
  store.addRecord(nameStackUnit, 'ns-008', activated(activation), { previous: activation });
  assert.throws(() => currentProvisioned(store, readNameStackCurrent(store, 'ns-008')!),
    /activated receipt names another provisioned receipt/);
});

test('re-provisioning an activated name stack publishes a provisioned successor that keeps the anchor', () => {
  const { store, provisioned, activated } = fixture();
  const first = store.addRecord(nameStackUnit, 'ns-008', provisioned());
  assert.equal(lastActivated(store, readNameStackCurrent(store, 'ns-008')!), undefined);
  const activation = store.addRecord(nameStackUnit, 'ns-008', activated(first), { previous: first });
  const second = publishRevision(store, nameStackUnit, 'ns-008', provisioned({ runtime: { watcher_instance_id: 'i-2' } }),
    { expected: activation });
  assert.equal(second.published, true);
  assert.equal(second.record.stage, 'provisioned');
  assert.deepEqual(second.record.previous, activation);
  assert.equal(second.record.requires.relayer, undefined);
  assert.deepEqual(readNameStackCurrent(store, 'ns-008')!.ref, second.ref);
  assert.throws(() => planRevision(store, nameStackUnit, 'ns-008',
    provisioned({ contractChoices: { ...choices, registrationFee: '21' } })), /contractChoices is fixed for ns-008/);
  // Re-activation takes the registry transaction from the last activation, past any provisioned revisions since.
  publishRevision(store, nameStackUnit, 'ns-008', provisioned({ runtime: { watcher_instance_id: 'i-3' } }),
    { expected: second.ref });
  const current = readNameStackCurrent(store, 'ns-008')!;
  assert.equal(current.record.runtime && (current.record.runtime as Json).watcher_instance_id, 'i-3');
  assert.equal(lastActivated(store, current)?.resolverTxHash, hex('a', 64));
});
