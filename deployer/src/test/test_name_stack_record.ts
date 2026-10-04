import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { bridgeUnit } from '../bridge/bridge_receipt.js';
import { root } from '../lib/commands.js';
import { readRecord, unitDirectory } from '../lib/unit_record.js';
import {
  contractSeedFor,
  nameStackAnchor,
  nameStackUnit,
  parseContractChoices,
  parseContractSeedDocument,
  requireUnchangedContracts,
  resolveNameStack,
} from '../resolver/name_stack_record.js';
import {
  addBridge,
  addChannel,
  bridgeCandidate,
  chain,
  dependsOn,
  hex,
  memoryStore,
  portal,
  seed,
} from './fixtures.js';

const choices = {
  owner: portal,
  domainOwner: portal,
  initialBeneficiary: portal,
  depositFee: '1',
  registrationMin: '100',
  registrationFee: '20',
  registrationDepositFee: '10',
  metadataUpdateFee: '5',
};
const { owner: _owner, domainOwner: _domainOwner, initialBeneficiary: _beneficiary, ...seedChoices } = choices;
const pin = { circuitSha256: 'c'.repeat(64), vkSha256: 'd'.repeat(64), verifierSha256: 'e'.repeat(64) };

function fixture() {
  const store = memoryStore();
  const { ref: bridgeRef, candidate: bridge } = addBridge(store, 'brg-v5');
  const channelRef = addChannel(store, 'chn-v5');
  const requires = {
    bridge: dependsOn(store, 'identity', bridgeRef),
    channel: dependsOn(store, 'identity', channelRef),
  };
  return { store, bridge, bridgeRef, channelRef, requires };
}

test('name stack takes its chain from the environment and accepts any channel on it', () => {
  const { store, bridgeRef, channelRef } = fixture();
  const resolved = resolveNameStack(store, bridgeRef, channelRef, 'ns-v5');
  assert.equal(resolved.bridge.id, 'brg-v5');
  assert.equal(resolved.chain.registryAddress, chain.registryAddress);
  assert.equal(resolved.seed.underlyingAddress, seed.underlyingAddress);
  assert.equal(resolved.requires.channel?.pin, 'identity');
  const channel = store.read(channelRef.path);
  const otherRollup = store.add(unitDirectory('channel', 'chn-v5'), { ...channel, rollup: hex('3', 40) });
  assert.throws(() => resolveNameStack(store, bridgeRef, otherRollup, 'ns-v5'), /channel is on another chain/);
  const staging = store.add(unitDirectory('channel', 'chn-v5'), { ...channel, environment: 'staging' });
  assert.throws(() => resolveNameStack(store, bridgeRef, staging, 'ns-v5'), /belongs to another environment/);
  const badSeed = store.add('deployments/seeds/bridges/brg-v5', { ...seed, rollup: chain.rollup });
  const badBridge = store.addRecord(bridgeUnit, 'brg-v5', bridgeCandidate('brg-v5', badSeed), { current: false });
  assert.throws(
    () => resolveNameStack(store, badBridge, channelRef, 'ns-v5'),
    /bridge seed has fields it must not carry: rollup/,
  );
});

test('anchors pin the bridge and channel identities, contract choices and resolver pins only', () => {
  const { store, bridge, bridgeRef, requires } = fixture();
  const parsed = parseContractChoices(choices);
  const anchor = nameStackAnchor(requires, parsed, pin);
  assert.equal(anchor, nameStackAnchor(requires, parsed, pin));
  assert.notEqual(anchor, nameStackAnchor(requires, parseContractChoices({ ...choices, registrationFee: '21' }), pin));
  assert.notEqual(
    anchor,
    nameStackAnchor({ ...requires, bridge: { ...requires.bridge, anchorSha256: 'f'.repeat(64) } }, parsed, pin),
  );
  assert.notEqual(
    anchor,
    nameStackAnchor({ ...requires, channel: { ...requires.channel, id: 'chn-v998' } }, parsed, pin),
  );
  assert.notEqual(anchor, nameStackAnchor(requires, parsed, { ...pin, vkSha256: 'f'.repeat(64) }));
  // A bridge periphery revision keeps the bridge's identity, and so the name stack's anchor.
  const revision = store.addRecord(
    bridgeUnit,
    'brg-v5',
    { ...bridge, proverSubsidy: hex('8', 40) },
    { previous: bridgeRef },
  );
  assert.equal(nameStackAnchor({ ...requires, bridge: dependsOn(store, 'identity', revision) }, parsed, pin), anchor);
});

test('a name stack record names its dependencies by identity and keeps its anchor through activation', () => {
  const { store, bridgeRef, channelRef, requires } = fixture();
  const provisioned = store.addRecord(
    nameStackUnit,
    'ns-v5',
    { stage: 'provisioned', requires, contractChoices: choices, resolverPin: pin },
    { current: false },
  );
  const record = readRecord(store, nameStackUnit, provisioned);
  assert.equal(record.anchorSha256, nameStackAnchor(requires, parseContractChoices(choices), pin));
  const tampered = store.add(unitDirectory('nameStack', 'ns-v5'), {
    ...store.read(provisioned.path),
    contractChoices: { ...choices, registrationFee: '21' },
  });
  assert.throws(() => readRecord(store, nameStackUnit, tampered), /anchorSha256 differs from its fixed values/);
  assert.throws(
    () =>
      store.addRecord(nameStackUnit, 'ns-v5', {
        stage: 'activated',
        requires,
        provisioned,
        contractChoices: choices,
        resolverPin: pin,
      }),
    /requires.relayer must be an identity dependency on a relayer/,
  );
  assert.throws(
    () =>
      store.addRecord(nameStackUnit, 'ns-v5', {
        stage: 'provisioned',
        requires: { ...requires, bridge: dependsOn(store, 'exact', bridgeRef) },
        contractChoices: choices,
        resolverPin: pin,
      }),
    /requires.bridge must be an identity dependency on a bridge/,
  );
  const otherBridge = addBridge(store, 'brg-v6').ref;
  assert.throws(
    () => resolveNameStack(store, otherBridge, channelRef, 'ns-v5', record.requires),
    /name stack dependencies differ from the records they name/,
  );
});

test('re-provisioning must reuse every contract', () => {
  const contracts = {
    chainId: 11155111,
    portalAddress: portal,
    nameRegistryAddress: `0x${'A'.repeat(40)}`,
    registryResolverPointerBefore: `0x${'0'.repeat(40)}`,
  };
  const pins = { factory: `0x${'b'.repeat(40)}`, implementation: `0x${'c'.repeat(40)}` };
  const previous = { contracts, accountFactoryPins: pins };
  requireUnchangedContracts(
    previous,
    { ...contracts, nameRegistryAddress: `0x${'a'.repeat(40)}`, registryResolverPointerBefore: `0x${'d'.repeat(40)}` },
    pins,
  );
  assert.throws(
    () => requireUnchangedContracts(previous, { ...contracts, nameRegistryAddress: `0x${'e'.repeat(40)}` }, pins),
    /contracts differ/,
  );
  assert.throws(
    () => requireUnchangedContracts(previous, contracts, { ...pins, factory: `0x${'e'.repeat(40)}` }),
    /contracts differ/,
  );
});

test('contract choices reject underfunded registration', () => {
  assert.throws(() => parseContractChoices({ ...choices, registrationFee: '1' }), /below SIPA fee/);
});

test('checked-in local name stack example supplies choices', () => {
  const file = path.join(root, 'environments/deployments/seeds/local/namestacks/example.json');
  const choices = parseContractSeedDocument(JSON.parse(readFileSync(file, 'utf8')));
  assert.equal(choices.registrationMin, '750000');
});

test('checked-in dev name stack example uses staging economics', () => {
  assert.ok(readdirSync(path.join(root, 'environments/deployments/seeds/dev/namestacks')).includes('example.json'));
  const file = path.join(root, 'environments/deployments/seeds/dev/namestacks/example.json');
  const choices = parseContractSeedDocument(JSON.parse(readFileSync(file, 'utf8')));
  assert.equal(choices.registrationMin, '9500000000000000000');
});

test('name stack seed rejects retired creation-proof pins', () => {
  assert.throws(
    () =>
      parseContractSeedDocument({
        deployment: {
          ...seedChoices,
          accountFactoryCodeHash: `0x${'1'.repeat(64)}`,
        },
      }),
    /missing or unexpected fields/,
  );
});

test('name stack seed rejects missing, unexpected and invalid values', () => {
  assert.equal(parseContractSeedDocument({ deployment: seedChoices }).registrationFee, '20');
  const { registrationFee: _registrationFee, ...missingFee } = seedChoices;
  assert.throws(() => parseContractSeedDocument({ deployment: missingFee }), /missing or unexpected fields/);
  assert.throws(
    () => parseContractSeedDocument({ deployment: { ...seedChoices, extra: '1' } }),
    /missing or unexpected fields/,
  );
  assert.throws(
    () => parseContractSeedDocument({ deployment: { ...seedChoices, registrationFee: 'REVIEW_ME' } }),
    /invalid registration fee/,
  );
  assert.throws(
    () => parseContractSeedDocument({ deployment: seedChoices, policies: {} }),
    /must contain only deployment/,
  );
});

test('name stack seed holds only fees; owner and beneficiary come from the environment and bridge', () => {
  assert.throws(() => parseContractSeedDocument({ deployment: choices }), /missing or unexpected fields/);
  const document = { deployment: seedChoices };
  const owner = hex('a', 40);
  const { choices: resolved, sha256 } = contractSeedFor(document, { owner, fpcFunder: hex('f', 40) });
  assert.deepEqual(resolved, { ...choices, owner, domainOwner: owner, initialBeneficiary: hex('f', 40) });
  assert.deepEqual(Object.keys(resolved), Object.keys(choices));
  assert.equal(contractSeedFor(document, { owner: hex('b', 40), fpcFunder: hex('e', 40) }).sha256, sha256);
  assert.throws(() => contractSeedFor(document, { owner, fpcFunder: hex('0', 40) }), /must be nonzero/);
  assert.throws(() => contractSeedFor(document, { owner: hex('0', 40), fpcFunder: hex('f', 40) }), /must be nonzero/);
});
