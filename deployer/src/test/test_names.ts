import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { publishRevision, requireAnchor } from '../lib/unit_record.js';
import { type AccountsBody, accountsUnit } from '../names/accounts.js';
import { namesPlanInputs, requirePermanentAccountsContracts, reviewNamesPlan } from '../names/common.js';
import { nameCoreUnit, parseNameCoreSeedDocument, resolveNameCore } from '../names/name_core.js';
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
    requires: {
      accounts: dependsOn(store, 'identity', accounts),
      bridge: dependsOn(store, 'identity', bridgeRef),
      channel: dependsOn(store, 'identity', channelRef),
    },
    owner,
    initialBeneficiary: hex('b', 40),
    seed: fees,
    portal,
    sipaFactoryGeneration: 0,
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

test('the name-core seed holds the five fees', () => {
  assert.deepEqual(parseNameCoreSeedDocument({ deployment: fees }), fees);
  // The deployer raises the SIPAFactory generation; the seed does not name the factory.
  assert.throws(
    () => parseNameCoreSeedDocument({ deployment: { ...fees, sipaFactoryLabel: 'sipa-factory-2' } }),
    /missing or unexpected/,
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

test('name-core binds a channel on its bridge L2, and the operator serves that channel', () => {
  const f = units();
  const resolved = resolveNameCore(f.store, f.accountsRef, f.bridge.ref, f.channelRef);
  assert.equal(resolved.requires.channel?.id, 'chn-v1');
  assert.equal(resolved.requires.channel?.pin, 'identity');
  assert.equal(resolved.channel.executor.address, hex('B', 40));
  const otherL2 = addChannel(f.store, 'chn-v2', { rollupVersion: '7', rollup: hex('3', 40) });
  assert.throws(
    () => resolveNameCore(f.store, f.accountsRef, f.bridge.ref, otherL2),
    /channel is on another L2 than the bridge/,
  );
  const sameL2 = addChannel(f.store, 'chn-v3');
  assert.throws(
    () => resolveOperator(f.store, f.accountsRef, f.nameCoreRef, sameL2),
    /name-core is bound to another channel/,
  );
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
    writeFileSync(recorded, JSON.stringify({ setResolver: resolver, setDepositConfig: ['1', '2', '3'] }));
    namesPlanInputs(['name-core', planFile(directory, [repoint(resolver)]), recorded, out]);
    assert.equal(readFileSync(out, 'utf8'), `previousResolver = "${resolver}"\n`);
    // Each case below is a separate release, so none starts from the values an earlier pass found.
    const fresh = () => rmSync(`${out}.json`, { force: true });

    fresh();
    const config = {
      id: 'call:setDepositConfig',
      action: 'conflict',
      address: hex('A', 40),
      observation: { bindingChecks: [{ observed: 'other', actual: ['1', '2', '3'] }] },
    };
    namesPlanInputs(['name-core', planFile(directory, [config]), recorded, out]);
    assert.equal(readFileSync(out, 'utf8'), 'previousDepositConfig = ["1","2","3"]\n');
    // A later pass over the same release keeps what the earlier one found.
    namesPlanInputs(['name-core', planFile(directory, [repoint(resolver)]), recorded, out]);
    assert.equal(
      readFileSync(out, 'utf8'),
      `previousDepositConfig = ["1","2","3"]\npreviousResolver = "${resolver}"\n`,
    );
    fresh();

    assert.throws(
      () => namesPlanInputs(['name-core', planFile(directory, [repoint(hex('9', 40))]), recorded, out]),
      /changed outside the deployer/,
    );
    writeFileSync(recorded, '{}');
    assert.throws(
      () => namesPlanInputs(['name-core', planFile(directory, [repoint(resolver)]), recorded, out]),
      /no receipt recorded a value/,
    );
    // Without the factory state, a bless conflict is left for the review to report.
    fresh();
    namesPlanInputs(['name-core', planFile(directory, [{ ...repoint(resolver), id: 'call:blessDepositSIPA' }]), recorded, out]);
    assert.equal(readFileSync(out, 'utf8'), '\n');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a bless slot taken by the recorded implementation raises the SIPAFactory generation, and nothing else does', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'names-factory-'));
  try {
    const recorded = path.join(directory, 'calls.json');
    const factory = path.join(directory, 'factory.json');
    const out = path.join(directory, 'previous.ethpvars');
    writeFileSync(recorded, '{}');
    const previousSIPA = hex('0', 39) + '4';
    writeFileSync(
      factory,
      JSON.stringify({ generation: 1, portal, blessed: { 'call:blessRegistrationSIPA': previousSIPA } }),
    );
    const bless = (actual: string) => ({
      id: 'call:blessRegistrationSIPA',
      action: 'conflict',
      address: hex('2', 40),
      observation: { bindingChecks: [{ observed: 'other', actual }] },
    });
    const run = (resources: Json[]) => {
      rmSync(`${out}.json`, { force: true });
      namesPlanInputs(['name-core', planFile(directory, resources), recorded, out, factory]);
      return readFileSync(out, 'utf8');
    };

    // The receipt's own implementation holds the slot: a new implementation needs the next factory generation.
    assert.equal(run([bless(previousSIPA.toUpperCase().replace('0X', '0x'))]), 'sipaFactoryGeneration = 2\n');
    // Several taken slots still raise it once.
    const previousMetadataSIPA = hex('0', 39) + '9';
    writeFileSync(
      factory,
      JSON.stringify({
        generation: 1,
        portal,
        blessed: { 'call:blessRegistrationSIPA': previousSIPA, 'call:blessUpdateMetadataSIPA': previousMetadataSIPA },
      }),
    );
    assert.equal(
      run([bless(previousSIPA), { ...bless(previousMetadataSIPA), id: 'call:blessUpdateMetadataSIPA' }]),
      'sipaFactoryGeneration = 2\n',
    );
    // An implementation the receipt does not know holds the slot.
    assert.throws(() => run([bless(hex('9', 40))]), /changed outside the deployer/);
    // A bless that will simply run, or is already done, raises nothing.
    assert.equal(run([{ ...bless(previousSIPA), action: 'call' }]), '\n');

    // The pass after the raise plans the new factory, where the bless runs; the raised generation is kept, and the
    // repoints it causes are found.
    rmSync(`${out}.json`, { force: true });
    namesPlanInputs(['name-core', planFile(directory, [bless(previousSIPA)]), recorded, out, factory]);
    const controller = hex('F', 40).toLowerCase();
    writeFileSync(recorded, JSON.stringify({ setRegistrationController: controller }));
    namesPlanInputs([
      'name-core',
      planFile(directory, [
        { ...bless(previousSIPA), action: 'call' },
        {
          id: 'call:setRegistrationController',
          action: 'conflict',
          address: hex('D', 40),
          observation: { bindingChecks: [{ observed: 'other', actual: controller }] },
        },
      ]),
      recorded,
      out,
      factory,
    ]);
    assert.equal(
      readFileSync(out, 'utf8'),
      `sipaFactoryGeneration = 2\npreviousRegistrationController = "${controller}"\n`,
    );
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

test('an accounts plan deploys the NameRegistry and account factory once and never moves them', () => {
  const planned = (id: string, action: string, previousAddress: string | null) => ({
    id,
    action,
    address: hex('2', 40),
    observation: { stateComparison: { previousAddress } },
  });
  requirePermanentAccountsContracts([
    planned('contract:nameRegistry', 'deploy', null),
    planned('contract:accountFactory', 'deploy', null),
  ]);
  requirePermanentAccountsContracts([planned('contract:nameRegistry', 'reuse', hex('1', 40))]);
  requirePermanentAccountsContracts([planned('contract:accountMetadataRegistry', 'deploy', hex('1', 40))]);
  for (const id of ['contract:nameRegistry', 'contract:accountFactory']) {
    assert.throws(
      () => requirePermanentAccountsContracts([planned(id, 'deploy', hex('1', 40))]),
      new RegExp(`${id} would move from 0x1{40} to 0x2{40}; .* needs a new accounts ID`),
    );
  }
});
