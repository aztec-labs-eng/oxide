import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { publishRevision, requireAnchor } from '../lib/unit_record.js';
import { type AccountsBody, accountsUnit } from '../names/accounts.js';
import { namesPlanInputs, reviewNamesPlan } from '../names/common.js';
import { nameCoreUnit, parseNameCoreSeedDocument } from '../names/name_core.js';
import { operatorUnit, resolveOperator } from '../resolver/operator.js';
import { channelUnit } from '../channel/channel_record.js';
import { addBridge, addChannel, chain, channelCandidate, dependsOn, hex, memoryStore, portal } from './fixtures.js';

type Json = Record<string, unknown>;
const owner = hex('0', 39) + 'b';
const fees = {
  depositFee: '1',
  registrationMin: '100',
  registrationFee: '20',
  registrationDepositFee: '10',
  metadataUpdateFee: '5',
};

function units() {
  const store = memoryStore();
  const accountsCandidate = (values: Json = {}) => ({
    stage: 'deployed',
    requires: {},
    owner,
    domainOwner: owner,
    l1ChainId: chain.chainId,
    l1GenesisHash: chain.genesisHash,
    contracts: {
      nameRegistry: hex('D', 40),
      accountMetadataRegistry: hex('E', 40),
      accountFactory: hex('0', 39) + '8',
      accountImplementation: hex('0', 39) + 'c',
    },
    ...values,
  });
  const accountsRef = store.addRecord(accountsUnit, 'acc-v1', accountsCandidate());
  const bridge = addBridge(store, 'brg-v1');
  const channelRef = addChannel(store, 'chn-v1');
  const nameCoreCandidate = (accounts = accountsRef, bridgeRef = bridge.ref, values: Json = {}) => ({
    stage: 'deployed',
    requires: { accounts: dependsOn(store, 'identity', accounts), bridge: dependsOn(store, 'identity', bridgeRef) },
    owner,
    initialBeneficiary: hex('b', 40),
    seed: fees,
    portal,
    contracts: {
      sipaFactory: hex('0', 39) + '2',
      depositSIPA: hex('0', 39) + '3',
      registrationSIPA: hex('0', 39) + '4',
      updateMetadataSIPA: hex('0', 39) + '9',
      depositSubsidy: null,
      namePortal: hex('0', 39) + '1',
      registrationController: hex('F', 40),
      entryPoint: hex('0', 39) + 'e',
      resolver: hex('0', 39) + '5',
      resolverVerifier: hex('0', 39) + '6',
      resolverTranscript: hex('0', 39) + '7',
    },
    calls: {},
    ...values,
  });
  const nameCoreRef = store.addRecord(nameCoreUnit, 'nc-v1', nameCoreCandidate());
  return { store, accountsCandidate, accountsRef, bridge, channelRef, nameCoreCandidate, nameCoreRef };
}

test('the name-core seed holds the five fees and an optional SIPAFactory label', () => {
  assert.deepEqual(parseNameCoreSeedDocument({ deployment: fees }), fees);
  assert.equal(
    parseNameCoreSeedDocument({ deployment: { ...fees, sipaFactoryLabel: 'sipa-factory-2' } }).sipaFactoryLabel,
    'sipa-factory-2',
  );
  assert.throws(() => parseNameCoreSeedDocument({ deployment: { ...fees, owner } }), /missing or unexpected/);
  assert.throws(() => parseNameCoreSeedDocument({ deployment: fees, policies: {} }), /only deployment/);
  assert.throws(
    () => parseNameCoreSeedDocument({ deployment: { ...fees, registrationFee: '5' } }),
    /registration fee cannot be below SIPA fee/,
  );
  assert.throws(() => parseNameCoreSeedDocument({ deployment: { ...fees, registrationMin: '0' } }), /must be positive/);
});

test('accounts keep their owner for life', () => {
  const f = units();
  const current = { ref: f.accountsRef, etag: '', record: f.store.read(f.accountsRef.path) } as never;
  requireAnchor(accountsUnit, current, { owner, domainOwner: owner } as AccountsBody, {});
  assert.throws(
    () => requireAnchor(accountsUnit, current, { owner: hex('1', 40), domainOwner: owner } as AccountsBody, {}),
    /owner is fixed for acc-v1; a new value needs a new accounts ID/,
  );
});

test('name-core stays on its accounts and initial beneficiary, and moves to a new bridge as a revision', () => {
  const f = units();
  const next = addBridge(f.store, 'brg-v2');
  const moved = publishRevision(f.store, nameCoreUnit, 'nc-v1', f.nameCoreCandidate(f.accountsRef, next.ref));
  assert.equal(moved.published, true);
  assert.equal(moved.record.requires.bridge?.id, 'brg-v2');

  const otherAccounts = f.store.addRecord(accountsUnit, 'acc-v2', f.accountsCandidate());
  assert.throws(
    () => publishRevision(f.store, nameCoreUnit, 'nc-v1', f.nameCoreCandidate(otherAccounts, next.ref)),
    /accounts is fixed for nc-v1; a new value needs a new name core ID/,
  );
  assert.throws(
    () =>
      publishRevision(
        f.store,
        nameCoreUnit,
        'nc-v1',
        f.nameCoreCandidate(f.accountsRef, next.ref, { initialBeneficiary: hex('c', 40) }),
      ),
    /initialBeneficiary is fixed for nc-v1/,
  );
});

test('an operator stays on its accounts and operator address, and follows name-core, bridge and channel', () => {
  const f = units();
  const resolved = resolveOperator(f.store, f.accountsRef, f.nameCoreRef, f.channelRef);
  assert.equal(resolved.requires.nameCore?.pin, 'exact');
  assert.equal(resolved.requires.bridge?.id, 'brg-v1');
  const candidate = (requires: typeof resolved.requires, values: Json = {}) => ({
    stage: 'deployed',
    requires,
    operator: owner,
    entry: { publicKey: { x: '1', y: '2' }, l2Address: hex('a', 64), url: 'https://rop-v1.example/x', oxidePortal: portal },
    ...values,
  });
  publishRevision(f.store, operatorUnit, 'rop-v1', candidate(resolved.requires));
  const next = addBridge(f.store, 'brg-v2');
  const core = f.store.addRecord(nameCoreUnit, 'nc-v1', f.nameCoreCandidate(f.accountsRef, next.ref), {
    previous: f.nameCoreRef,
  });
  const moved = resolveOperator(f.store, f.accountsRef, core, f.channelRef);
  assert.equal(publishRevision(f.store, operatorUnit, 'rop-v1', candidate(moved.requires)).published, true);
  assert.throws(
    () =>
      publishRevision(f.store, operatorUnit, 'rop-v1', candidate(moved.requires, { operator: hex('2', 40) })),
    /operator is fixed for rop-v1/,
  );

  const otherAccounts = f.store.addRecord(accountsUnit, 'acc-v2', f.accountsCandidate());
  assert.throws(
    () => resolveOperator(f.store, otherAccounts, f.nameCoreRef, f.channelRef),
    /name-core is bound to other accounts/,
  );
  const otherL2 = addChannel(f.store, 'chn-v2', { rollupVersion: '7', rollup: hex('3', 40) });
  assert.throws(() => resolveOperator(f.store, f.accountsRef, f.nameCoreRef, otherL2), /channel is on another L2/);
});

test('a channel ID stays on one L2', () => {
  const f = units();
  assert.throws(
    () => publishRevision(f.store, channelUnit, 'chn-v1', channelCandidate({ rollupVersion: '7', rollup: hex('3', 40) }) as never),
    /rollupVersion, rollup are fixed for chn-v1; a new value needs a new channel ID/,
  );
});

function planFile(directory: string, resources: Json[]): string {
  const file = path.join(directory, 'plan.json');
  writeFileSync(file, JSON.stringify({ planHash: hex('1', 64), resources, warnings: [] }));
  return file;
}

const repoint = (actual: unknown) => ({
  id: 'call:setResolver',
  action: 'conflict',
  address: hex('D', 40),
  observation: {
    reasons: ['Binding resolver is neither the allowed before value nor the desired value.'],
    bindingChecks: [{ observed: 'other', actual }],
  },
});

test('a repoint call starts from the value the current receipt recorded, and nothing else', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'names-plan-'));
  try {
    const recorded = path.join(directory, 'calls.json');
    const out = path.join(directory, 'previous.ethpvars');
    const resolver = (hex('0', 39) + '5').toLowerCase();
    writeFileSync(recorded, JSON.stringify({ setResolver: resolver, setDepositConfig: ['1', '2', '3', '4', '5'] }));
    namesPlanInputs(['name-core', planFile(directory, [repoint(resolver)]), recorded, out]);
    assert.equal(readFileSync(out, 'utf8'), `previousResolver = "${resolver}"\n`);

    const config = {
      id: 'call:setDepositConfig',
      action: 'conflict',
      address: hex('A', 40),
      observation: { bindingChecks: [{ observed: 'other', actual: ['1', '2', '3', '4', '5'] }] },
    };
    namesPlanInputs(['name-core', planFile(directory, [config]), recorded, out]);
    assert.equal(readFileSync(out, 'utf8'), 'previousDepositConfig = ["1","2","3","4","5"]\n');

    assert.throws(
      () => namesPlanInputs(['name-core', planFile(directory, [repoint(hex('9', 40))]), recorded, out]),
      /changed outside the deployer/,
    );
    writeFileSync(recorded, '{}');
    assert.throws(
      () => namesPlanInputs(['name-core', planFile(directory, [repoint(resolver)]), recorded, out]),
      /no receipt recorded a value/,
    );
    // Conflicts on other resources are left for the review to report.
    namesPlanInputs(['name-core', planFile(directory, [{ ...repoint(resolver), id: 'call:blessDepositSIPA' }]), recorded, out]);
    assert.equal(readFileSync(out, 'utf8'), '\n');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a name plan may deploy and call anything, but never with a conflict or duplicate address', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'names-review-'));
  try {
    const deploy = (id: string, address: string) => ({ id, action: 'deploy', address });
    reviewNamesPlan(['name-core', planFile(directory, [deploy('contract:a', hex('1', 40)), deploy('contract:b', hex('2', 40))])]);
    assert.throws(
      () => reviewNamesPlan(['name-core', planFile(directory, [deploy('contract:a', hex('1', 40)), repoint(hex('9', 40))])]),
      /call:setResolver is conflict \(Binding resolver/,
    );
    assert.throws(
      () => reviewNamesPlan(['name-core', planFile(directory, [deploy('contract:a', hex('1', 40)), deploy('contract:b', hex('1', 40))])]),
      /duplicate contract addresses/,
    );
    assert.throws(() => reviewNamesPlan(['accounts', planFile(directory, [])]), /usage/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
