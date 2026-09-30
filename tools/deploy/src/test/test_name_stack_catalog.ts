import assert from 'node:assert/strict';
import { test } from 'node:test';
import { immutableAnchors, parseContractChoices, parseContractProfileText, readContractProfile,
  resolveNameStack } from '../name_stack_catalog.js';

const hash = 'a'.repeat(64);
const ref = (part: string) => ({ path: `oxide-poc/dev/${part}/${hash}.json`, sha256: hash });
const coreRef = ref('deployments/bridge/brg-dev-cust-005');
const targetRef = ref('deployments/targets/brg-dev-cust-005');
const hostRef = ref('deployments/host/enc-dev-cust-005-001');
const operationsRef = ref('deployments/operations/ops-dev-005');
const portal = `0x${'1'.repeat(40)}`;
const token = `0x${'2'.repeat(64)}`;
const rollup = `0x${'3'.repeat(40)}`;
const target = { id: 'cust-005', environment: 'dev', chainId: 11155111,
  genesisHash: `0x${'4'.repeat(64)}`, rollupVersion: '1', rollup,
  underlyingAddress: `0x${'5'.repeat(40)}`, fpcFundingCut: '1' };
const core = { schemaVersion: 3, stage: 'core', environment: 'dev', bridgeId: 'brg-dev-cust-005',
  workspace: 'dev__brg-dev-cust-005', sourceCommit: 'b'.repeat(40), targetSha256: hash,
  target: targetRef, l1ChainId: target.chainId, l1GenesisHash: target.genesisHash,
  rollupVersion: target.rollupVersion, rollup, portal, token,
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
  l2Artifact: { path: `oxide-poc/dev/artifacts/contracts/l2-token/${hash}/OxideToken.json`,
    sha256: hash, classId: token } };
const artifact = (kind: string, file: string) => ({
  path: `oxide-poc/dev/artifacts/host/${kind}/${hash}/${file}`, sha256: hash });
const host = { schemaVersion: 1, environment: 'dev', hostReleaseId: 'enc-dev-cust-005-001',
  core: coreRef, sourceCommit: 'b'.repeat(40), builder: {}, dockerImageId: `sha256:${hash}`,
  eif: artifact('eif', 'oxide.eif'), hostRuntimeBundle: artifact('runtime', 'host-runtime.tar.gz'),
  proxyBundle: artifact('proxy', 'proxy.bundle'),
  measurements: { PCR0: 'A'.repeat(96), PCR1: 'B'.repeat(96), PCR2: 'C'.repeat(96) },
  bridgeContext: { PORTAL_ADDRESS: portal, L1_CHAIN_ID: '11155111',
    L2_TOKEN_ADDRESS: token, ROLLUP_VERSION: '1' } };
const operations = { schemaVersion: 1, stage: 'verified', environment: 'dev',
  operationsId: 'ops-dev-005', bridgeId: 'brg-dev-cust-005', target: targetRef,
  l1ChainId: target.chainId, l1GenesisHash: target.genesisHash, rollup,
  executor: { address: `0x${'7'.repeat(40)}`, codeHash: token },
  broadcaster: { address: token, classId: token, verifiedAt: 'checkpointed',
    artifact: { path: `oxide-poc/dev/artifacts/contracts/l2-broadcaster/${hash}/Broadcaster.json`,
      sha256: hash } } };
const choices = { owner: portal, domainOwner: portal, initialBeneficiary: portal,
    depositFee: '1', registrationMin: '100', registrationFee: '20', registrationDepositFee: '10' };

test('name stack resolves one linked target and rejects a cross-bridge operations pair', () => {
  const objects = new Map<string, unknown>([[hostRef.path, host], [coreRef.path, core],
    [targetRef.path, target], [operationsRef.path, operations]]);
  const fetch = (reference: { path: string }) => objects.get(reference.path);
  const resolved = resolveNameStack(hostRef, operationsRef, 'dev', 'ns-dev-005', fetch);
  assert.equal(resolved.core.bridgeId, 'brg-dev-cust-005');
  objects.set(operationsRef.path, { ...operations, bridgeId: 'brg-dev-other' });
  assert.throws(() => resolveNameStack(hostRef, operationsRef, 'dev', 'ns-dev-005', fetch),
    /operations pair belongs to another target/);
});

test('immutable anchors pin upstream receipts and contract choices', () => {
  const parsed = parseContractChoices(choices);
  const anchor = immutableAnchors(hostRef, operationsRef, 'b'.repeat(40), parsed);
  assert.equal(anchor, immutableAnchors(hostRef, operationsRef, 'b'.repeat(40), parsed));
  assert.notEqual(anchor, immutableAnchors(hostRef, operationsRef, 'b'.repeat(40),
    parseContractChoices({ ...choices, registrationFee: '21' })));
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
