import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { coreAnchorSha256, parseCoreFacts, parseCoreReceipt } from '../core_receipt.js';
import { root } from '../lib/commands.js';
import { nameStackAnchors, parseContractChoices, parseContractProfileText, provisionedAnchors,
  readContractProfile, requireStoredAnchors, requireUnchangedContracts, resolveNameStack } from '../name_stack_catalog.js';

const chain = JSON.parse(readFileSync(path.join(root, 'infra/root/env.json'), 'utf8')).environments.dev.chain;

const hash = 'a'.repeat(64);
const ref = (part: string) => ({ path: `oxide-poc/dev/${part}/${hash}.json`, sha256: hash });
const coreRef = ref('deployments/bridge/brg-dev-cust-005');
const seedRef = ref('deployments/seeds/brg-dev-cust-005');
const operationsRef = ref('deployments/operations/ops-dev-005');
const portal = `0x${'1'.repeat(40)}`;
const token = `0x${'2'.repeat(64)}`;
const onChain = { l1ChainId: chain.chainId, l1GenesisHash: chain.genesisHash, rollupVersion: chain.rollupVersion,
  rollup: chain.rollup };
const seed = { underlyingAddress: `0x${'5'.repeat(40)}`, underlyingCodeHash: token, subsidyOwner: portal,
  rate: '1', globalLimit: '1000', fpcFundingCut: '1', withdrawalSubsidyEnabled: false,
  withdrawalPriceFeedAddress: null, withdrawalPriceFeedCodeHash: null };
const facts = { stage: 'core', environment: 'dev', bridgeId: 'brg-dev-cust-005',
  workspace: 'dev__brg-dev-cust-005', sourceCommit: 'b'.repeat(40), seed: seedRef, ...onChain, portal, token,
  proverSubsidy: `0x${'6'.repeat(40)}`, withdrawalSubsidy: null, withdrawalPriceFeed: null,
  plainWithdrawalExecutor: `0x${'8'.repeat(40)}`, fpcFunder: `0x${'9'.repeat(40)}`,
  certManager: `0x${'a'.repeat(40)}`, nitroValidator: `0x${'b'.repeat(40)}`,
  frozenNotesRefundVerifier: `0x${'c'.repeat(40)}`, frozenDepositRefundVerifier: `0x${'d'.repeat(40)}`,
  unprocessedDepositRefundVerifier: `0x${'e'.repeat(40)}`, frozenNotesRefundVkSha256: 'c'.repeat(64),
  frozenDepositRefundVkSha256: 'd'.repeat(64), unprocessedDepositRefundVkSha256: 'e'.repeat(64),
  claimFpc: { beneficiary: token, classId: token, salt: token },
  l2Deployment: { address: token, portal, verifiedAt: 'checkpointed', classId: token },
  initialization: { action: 'initialized' },
  portalDeployment: { blockNumber: '1', transactionHash: token, blockHash: token, codeHash: token },
  peripheryDeployment: { withdrawalSubsidy: null,
    plainWithdrawalExecutor: { blockNumber: '1', transactionHash: token, blockHash: token, codeHash: token },
    proverSubsidy: { blockNumber: '1', transactionHash: token, blockHash: token, codeHash: token } },
  l2Artifact: { path: `oxide-poc/dev/artifacts/contracts/l2-token/${hash}/OxideToken.json`,
    sha256: hash, classId: token } };
const core = { ...facts, anchorSha256: coreAnchorSha256(parseCoreFacts(facts)), previous: null, retiredExecutors: [] };
const bridge = { bridgeId: core.bridgeId, anchorSha256: core.anchorSha256 };
const operations = { stage: 'verified', environment: 'dev', operationsId: 'ops-dev-005', ...onChain,
  executor: { address: `0x${'7'.repeat(40)}`, codeHash: token },
  broadcaster: { address: token, classId: token, verifiedAt: 'checkpointed',
    artifact: { path: `oxide-poc/dev/artifacts/contracts/l2-broadcaster/${hash}/Broadcaster.json`,
      sha256: hash } } };
const choices = { owner: portal, domainOwner: portal, initialBeneficiary: portal,
    depositFee: '1', registrationMin: '100', registrationFee: '20', registrationDepositFee: '10' };

const pin = { circuitSha256: 'c'.repeat(64), vkSha256: 'd'.repeat(64), verifierSha256: 'e'.repeat(64) };
const provisioned = () => {
  const receipt: Record<string, unknown> = { stage: 'provisioned', bridge, core: coreRef,
    operations: operationsRef, sourceCommit: 'b'.repeat(40), contractChoices: parseContractChoices(choices),
    resolverPin: pin };
  receipt.anchorsSha256 = provisionedAnchors(receipt, 'dev');
  return receipt;
};

test('name stack takes its chain from the environment and accepts any operations pair on it', () => {
  const objects = new Map<string, unknown>([[coreRef.path, core],
    [seedRef.path, seed], [operationsRef.path, operations]]);
  const fetch = (reference: { path: string }) => objects.get(reference.path);
  const resolved = resolveNameStack(coreRef, operationsRef, 'dev', 'ns-dev-005', fetch);
  assert.equal(resolved.core.bridgeId, 'brg-dev-cust-005');
  assert.equal(resolved.chain.registryAddress, chain.registryAddress);
  assert.equal(resolved.seed.underlyingAddress, seed.underlyingAddress);
  objects.set(operationsRef.path, { ...operations, rollup: `0x${'3'.repeat(40)}` });
  assert.throws(() => resolveNameStack(coreRef, operationsRef, 'dev', 'ns-dev-005', fetch),
    /operations pair is on another chain/);
  objects.set(operationsRef.path, { ...operations, environment: 'staging' });
  assert.throws(() => resolveNameStack(coreRef, operationsRef, 'dev', 'ns-dev-005', fetch),
    /not a verified operations pair/);
  objects.set(operationsRef.path, operations);
  objects.set(seedRef.path, { ...seed, rollup: chain.rollup });
  assert.throws(() => resolveNameStack(coreRef, operationsRef, 'dev', 'ns-dev-005', fetch),
    /bridge seed has fields it must not carry: rollup/);
});

test('anchors pin the bridge, operations pair, contract choices and resolver pins only', () => {
  const parsed = parseContractChoices(choices);
  const anchor = nameStackAnchors(bridge, operationsRef, parsed, pin);
  assert.equal(anchor, nameStackAnchors(bridge, operationsRef, parsed, pin));
  assert.notEqual(anchor, nameStackAnchors(bridge, operationsRef,
    parseContractChoices({ ...choices, registrationFee: '21' }), pin));
  assert.notEqual(anchor, nameStackAnchors({ ...bridge, anchorSha256: 'f'.repeat(64) }, operationsRef, parsed, pin));
  assert.notEqual(anchor, nameStackAnchors(bridge, ref('deployments/operations/ops-dev-other'), parsed, pin));
  assert.notEqual(anchor, nameStackAnchors(bridge, operationsRef, parsed, { ...pin, vkSha256: 'f'.repeat(64) }));
});

test('a new host release, source commit or core revision leaves the anchors unchanged', () => {
  const receipt = provisioned();
  const rebuilt = { ...receipt, sourceCommit: 'f'.repeat(40), host: ref('deployments/host/enc-dev-cust-005-002'),
    core: { path: `oxide-poc/dev/deployments/bridge/brg-dev-cust-005/${'f'.repeat(64)}.json`, sha256: 'f'.repeat(64) } };
  assert.equal(provisionedAnchors(rebuilt, 'dev'), receipt.anchorsSha256);
});

test('stored anchors are checked against the recorded inputs and the bridge of the core revision', () => {
  const parsedCore = parseCoreReceipt(core);
  requireStoredAnchors(provisioned(), 'dev', parsedCore);
  assert.throws(() => requireStoredAnchors({ ...provisioned(), operations: ref('deployments/operations/ops-x') },
    'dev', parsedCore), /anchors differ from its recorded inputs/);
  assert.throws(() => requireStoredAnchors({ ...provisioned(), stage: 'activated' }, 'dev', parsedCore),
    /recorded on the provisioned receipt/);
  assert.throws(() => requireStoredAnchors(provisioned(), 'dev',
    { ...parsedCore, anchorSha256: 'f'.repeat(64) }), /names another bridge/);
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
  const profile = readContractProfile('local', 'ns-local-001');
  assert.equal(profile.choices.registrationMin, '750000');
  assert.match(profile.sha256, /^[a-f0-9]{64}$/);
});

test('checked-in dev Etherplan profile uses the dev owner key and staging economics', () => {
  const profile = readContractProfile('dev', 'ns-dev-006');
  assert.equal(profile.choices.owner, '0x8fBe5FB4cf5a0Ef1eEEa7928b0866D553af2701A');
  assert.equal(profile.choices.domainOwner, profile.choices.owner);
  assert.equal(profile.choices.registrationMin, '9500000000000000000');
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
