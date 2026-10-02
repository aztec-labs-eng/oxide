import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bridgeUnit } from '../core_receipt.js';
import { nameStackAnchor, nameStackUnit, parseContractChoices, parseContractProfileText, readContractProfile,
  requireUnchangedContracts, resolveNameStack } from '../name_stack_catalog.js';
import { readRecord, unitDirectory } from '../unit_record.js';
import { addChannel, addCore, chain, coreCandidate, dependsOn, hex, memoryStore, portal, seed } from './fixtures.js';

const choices = { owner: portal, domainOwner: portal, initialBeneficiary: portal,
    depositFee: '1', registrationMin: '100', registrationFee: '20', registrationDepositFee: '10',
    metadataUpdateFee: '5' };
const pin = { circuitSha256: 'c'.repeat(64), vkSha256: 'd'.repeat(64), verifierSha256: 'e'.repeat(64) };

function fixture() {
  const store = memoryStore();
  const { ref: coreRef, candidate: core } = addCore(store, 'brg-005');
  const channelRef = addChannel(store, 'chn-005');
  const requires = { core: dependsOn(store, 'identity', coreRef), channel: dependsOn(store, 'identity', channelRef) };
  return { store, core, coreRef, channelRef, requires };
}

test('name stack takes its chain from the environment and accepts any channel on it', () => {
  const { store, coreRef, channelRef } = fixture();
  const resolved = resolveNameStack(store, coreRef, channelRef, 'ns-005');
  assert.equal(resolved.core.id, 'brg-005');
  assert.equal(resolved.chain.registryAddress, chain.registryAddress);
  assert.equal(resolved.seed.underlyingAddress, seed.underlyingAddress);
  assert.equal(resolved.requires.channel?.pin, 'identity');
  const channel = store.read(channelRef.path);
  const otherRollup = store.add(unitDirectory('channel', 'chn-005'), { ...channel, rollup: hex('3', 40) });
  assert.throws(() => resolveNameStack(store, coreRef, otherRollup, 'ns-005'), /channel is on another chain/);
  const staging = store.add(unitDirectory('channel', 'chn-005'), { ...channel, environment: 'staging' });
  assert.throws(() => resolveNameStack(store, coreRef, staging, 'ns-005'), /belongs to another environment/);
  const badSeed = store.add('deployments/seeds/brg-005', { ...seed, rollup: chain.rollup });
  const badCore = store.addRecord(bridgeUnit, 'brg-005', coreCandidate('brg-005', badSeed), { current: false });
  assert.throws(() => resolveNameStack(store, badCore, channelRef, 'ns-005'),
    /bridge seed has fields it must not carry: rollup/);
});

test('anchors pin the bridge and channel identities, contract choices and resolver pins only', () => {
  const { store, core, coreRef, requires } = fixture();
  const parsed = parseContractChoices(choices);
  const anchor = nameStackAnchor(requires, parsed, pin);
  assert.equal(anchor, nameStackAnchor(requires, parsed, pin));
  assert.notEqual(anchor, nameStackAnchor(requires, parseContractChoices({ ...choices, registrationFee: '21' }), pin));
  assert.notEqual(anchor, nameStackAnchor({ ...requires, core: { ...requires.core, anchorSha256: 'f'.repeat(64) } },
    parsed, pin));
  assert.notEqual(anchor, nameStackAnchor({ ...requires, channel: { ...requires.channel, id: 'chn-998' } }, parsed, pin));
  assert.notEqual(anchor, nameStackAnchor(requires, parsed, { ...pin, vkSha256: 'f'.repeat(64) }));
  // A core periphery revision keeps the bridge's identity, and so the name stack's anchor.
  const revision = store.addRecord(bridgeUnit, 'brg-005', { ...core, proverSubsidy: hex('8', 40) },
    { previous: coreRef });
  assert.equal(nameStackAnchor({ ...requires, core: dependsOn(store, 'identity', revision) }, parsed, pin), anchor);
});

test('a name stack record names its dependencies by identity and keeps its anchor through activation', () => {
  const { store, coreRef, channelRef, requires } = fixture();
  const provisioned = store.addRecord(nameStackUnit, 'ns-005', { stage: 'provisioned', requires,
    contractChoices: choices, resolverPin: pin }, { current: false });
  const record = readRecord(store, nameStackUnit, provisioned);
  assert.equal(record.anchorSha256, nameStackAnchor(requires, parseContractChoices(choices), pin));
  const tampered = store.add(unitDirectory('nameStack', 'ns-005'), { ...store.read(provisioned.path),
    contractChoices: { ...choices, registrationFee: '21' } });
  assert.throws(() => readRecord(store, nameStackUnit, tampered), /anchorSha256 differs from its fixed values/);
  assert.throws(() => store.addRecord(nameStackUnit, 'ns-005', { stage: 'activated', requires, provisioned,
    contractChoices: choices, resolverPin: pin }), /requires.relayer must be an identity dependency on a relayer/);
  assert.throws(() => store.addRecord(nameStackUnit, 'ns-005', { stage: 'provisioned',
    requires: { ...requires, core: dependsOn(store, 'exact', coreRef) }, contractChoices: choices, resolverPin: pin }),
  /requires.core must be an identity dependency on a bridge/);
  const otherCore = addCore(store, 'brg-006').ref;
  assert.throws(() => resolveNameStack(store, otherCore, channelRef, 'ns-005', record.requires),
    /name stack dependencies differ from the records they name/);
});

test('re-provisioning must reuse every contract', () => {
  const contracts = { chainId: 11155111, portalAddress: portal, nameRegistryAddress: `0x${'A'.repeat(40)}`,
    registryResolverPointerBefore: `0x${'0'.repeat(40)}` };
  const pins = { factory: `0x${'b'.repeat(40)}`, implementation: `0x${'c'.repeat(40)}` };
  const previous = { contracts, accountFactoryPins: pins };
  requireUnchangedContracts(previous, { ...contracts, nameRegistryAddress: `0x${'a'.repeat(40)}`,
    registryResolverPointerBefore: `0x${'d'.repeat(40)}` }, pins);
  assert.throws(() => requireUnchangedContracts(previous,
    { ...contracts, nameRegistryAddress: `0x${'e'.repeat(40)}` }, pins), /contracts differ/);
  assert.throws(() => requireUnchangedContracts(previous, contracts,
    { ...pins, factory: `0x${'e'.repeat(40)}` }), /contracts differ/);
});

test('contract choices reject underfunded registration', () => {
  assert.throws(() => parseContractChoices({ ...choices, registrationFee: '1' }),
  /below SIPA fee/);
});

test('checked-in local Etherplan profile supplies choices and a byte hash', () => {
  const profile = readContractProfile('local', 'ns-001');
  assert.equal(profile.choices.registrationMin, '750000');
  assert.match(profile.sha256, /^[a-f0-9]{64}$/);
});

test('checked-in dev Etherplan profile uses the dev owner key and staging economics', () => {
  for (const id of ['ns-008', 'ns-010']) {
    const profile = readContractProfile('dev', id);
    assert.equal(profile.choices.owner, '0x8fBe5FB4cf5a0Ef1eEEa7928b0866D553af2701A');
    assert.equal(profile.choices.domainOwner, profile.choices.owner);
    assert.equal(profile.choices.registrationMin, '9500000000000000000');
  }
});

test('Etherplan profile rejects the retired creation-proof pins', () => {
  const source = `${Object.entries(choices).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join('\n')}
accountFactoryCodeHash = "0x${'1'.repeat(64)}"`;
  assert.throws(() => parseContractProfileText(source), /unexpected Etherplan profile field: accountFactoryCodeHash/);
});

test('Etherplan profile rejects missing, duplicate and invalid values', () => {
  const source = Object.entries(choices)
    .map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join('\n');
  assert.equal(parseContractProfileText(source).registrationFee, '20');
  assert.throws(() => parseContractProfileText(source.replace('registrationFee = "20"', '')),
    /missing contract choices/);
  assert.throws(() => parseContractProfileText(`${source}\nowner = ${JSON.stringify(portal)}`),
    /duplicate Etherplan profile field/);
  assert.throws(() => parseContractProfileText(source.replace('registrationFee = "20"',
    'registrationFee = "REVIEW_ME"')), /invalid registration fee/);
});
