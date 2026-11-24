import assert from 'node:assert/strict';
import { test } from 'node:test';

import { accountsAdoptionAllowed } from '../lib/environment.js';
import { readRecord } from '../lib/unit_record.js';
import { type AccountsReceipt, accountsUnit, parseAccountsSeedDocument, readAccountsSeed } from '../names/accounts.js';
import { handoverFrom } from '../names/name_core.js';
import { type AdoptedAccountFactory, requirePlanMatchesPins } from '../resolver/account_factory_pins.js';
import { chain, hex, memoryStore } from './fixtures.js';

type Json = Record<string, unknown>;
const owner = hex('0', 39) + 'b';
const legacyNameCore = { registrationController: hex('1', 40), resolver: hex('2', 40) };
const adopt = {
  source: 'an earlier pipeline',
  domainOwner: hex('A', 40),
  nameRegistry: { address: hex('D', 40), codeHash: hex('3', 64) },
  accountMetadataRegistry: { address: hex('E', 40), codeHash: hex('4', 64) },
  accountFactory: { address: hex('0', 39) + '8', codeHash: hex('5', 64) },
  accountImplementationCodeHash: hex('6', 64),
  legacyNameCore,
};

test('an accounts seed adopts the three accounts contracts and names the earlier name contracts', () => {
  const parsed = parseAccountsSeedDocument({ adopt });
  assert.equal(parsed.domainOwner, hex('a', 40));
  assert.deepEqual(parsed.nameRegistry, { address: hex('d', 40), codeHash: hex('3', 64) });
  assert.deepEqual(parsed.legacyNameCore, legacyNameCore);
  assert.throws(() => parseAccountsSeedDocument({ adopt, deployment: {} }), /must contain only adopt/);
  assert.throws(() => parseAccountsSeedDocument({ adopt: { ...adopt, owner } }), /missing or unexpected fields/);
  const { legacyNameCore: _, ...withoutLegacy } = adopt;
  assert.throws(() => parseAccountsSeedDocument({ adopt: withoutLegacy }), /missing or unexpected fields/);
  assert.throws(
    () => parseAccountsSeedDocument({ adopt: { ...adopt, nameRegistry: { address: hex('D', 40) } } }),
    /adopted NameRegistry has missing or unexpected fields/,
  );
  assert.throws(
    () => parseAccountsSeedDocument({ adopt: { ...adopt, accountFactory: adopt.nameRegistry } }),
    /share an address/,
  );
});

test('only a profile that allows adoption may hold an accounts seed', () => {
  assert.equal(accountsAdoptionAllowed('sky-prod'), true);
  assert.equal(accountsAdoptionAllowed('dev'), true);
  assert.equal(accountsAdoptionAllowed('devnext'), false);
  assert.equal(readAccountsSeed('dev', 'acc-v1'), undefined);
  // The checked-in production seed parses, so a typo fails here rather than in the deployment.
  const seed = readAccountsSeed('sky-prod', 'acc-v1');
  assert.ok(seed);
  assert.match(seed.sha256, /^[a-f0-9]{64}$/);
});

test('an adopted accounts revision records its seed and the earlier name contracts', () => {
  const store = memoryStore();
  const candidate = (values: Json = {}) => ({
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
  const adopted = { source: 'an earlier pipeline', seedSha256: hex('7', 64).slice(2), legacyNameCore };
  const ref = store.addRecord(accountsUnit, 'acc-v1', candidate({ adopted }));
  assert.deepEqual(readRecord(store, accountsUnit, ref).adopted, adopted);
  const deployed = store.addRecord(accountsUnit, 'acc-v2', candidate());
  assert.equal(readRecord(store, accountsUnit, deployed).adopted, undefined);
  assert.throws(
    () => store.addRecord(accountsUnit, 'acc-v3', candidate({ adopted: { ...adopted, extra: true } })),
    /accounts adopted has missing or unexpected fields/,
  );
});

test('an adopted account factory keeps its address and is never deployed', () => {
  const pins: AdoptedAccountFactory = {
    chainId: 1,
    adopted: true,
    factory: hex('3', 40),
    accountFactoryCodeHash: hex('5', 64),
    accountImplementationCodeHash: hex('6', 64),
  };
  const plan = (value: Json) => ({
    resources: [{ id: 'contract:nameRegistry' }, { id: 'contract:accountFactory', ...value }],
  });
  requirePlanMatchesPins(plan({ action: 'reuse', address: pins.factory }), pins);
  assert.throws(
    () => requirePlanMatchesPins(plan({ action: 'reuse', address: hex('8', 40) }), pins),
    /places the account factory elsewhere/,
  );
  assert.throws(
    () => requirePlanMatchesPins(plan({ action: 'deploy', address: pins.factory }), pins),
    /deploys the adopted account factory/,
  );
});

test('a first name-core takes the NameRegistry over from the name contracts that adopted accounts name', () => {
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
  const seedSha256 = hex('7', 64).slice(2);
  const adoptedRef = store.addRecord(
    accountsUnit,
    'acc-v1',
    accountsCandidate({ adopted: { source: 'an earlier pipeline', seedSha256, legacyNameCore } }),
  );
  const adopted = readRecord(store, accountsUnit, adoptedRef) as AccountsReceipt;
  const deployed = readRecord(store, accountsUnit, store.addRecord(accountsUnit, 'acc-v2', accountsCandidate()));
  const { registrationController, resolver } = legacyNameCore;

  // The earlier pipeline's controller is intent-keyed, so it hands over no whitelist.
  assert.deepEqual(handoverFrom(store, adopted, registrationController, resolver), {
    calls: { setRegistrationController: registrationController, setResolver: resolver },
  });
  assert.deepEqual(handoverFrom(store, adopted, hex('0', 40), hex('0', 40)), { calls: {} });
  // Only the pair the seed names: a moved controller or resolver changed outside the deployer.
  assert.throws(
    () => handoverFrom(store, adopted, registrationController, hex('9', 40)),
    /which no name-core of acc-v1 recorded; it changed outside the deployer/,
  );
  // Accounts that the pipeline deployed never take over from contracts no name-core recorded.
  assert.throws(
    () => handoverFrom(store, deployed, registrationController, resolver),
    /which no name-core of acc-v2 recorded/,
  );
});
