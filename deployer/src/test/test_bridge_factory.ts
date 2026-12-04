import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  bridgeFactoryFacts,
  bridgeFactoryUnit,
  readCurrentBridgeFactory,
} from '../bridge_factory/bridge_factory_receipt.js';
import {
  bridgeFactorySeedBytes,
  bridgeFactorySeedSha256,
  parseBridgeFactorySeedDocument,
  readBridgeFactorySeedDocument,
} from '../bridge_factory/parse_bridge_factory_seed.js';
import { root } from '../lib/commands.js';
import { pcr0Hash } from '../lib/release_schema.js';
import { fakeAws, hostPcr0, hostRelease, l2, memoryStore, onChain, proof } from './fixtures.js';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const publishScript = `
import { readFileSync } from 'node:fs';
import { publishBridgeFactoryFacts } from ${JSON.stringify(new URL('../bridge_factory/bridge_factory_receipt.js', import.meta.url).href)};
console.log(JSON.stringify(await publishBridgeFactoryFacts(JSON.parse(readFileSync(process.argv[1], 'utf8')), process.argv[2])));
process.exit(0);
`;

const bucket = 'oxide-releases-dev-test';
const factoryPrefix = 'oxide-poc/dev/deployments/bridge-factory/bfc-test/';
const seedsRoot = path.join(root, 'environments/deployments/seeds');
const seedDocument = { deployment: { rollupVersion: l2.rollupVersion } };
// The CLI reads the fixture seed from a temporary seeds directory, so the test does not write into the source tree.
const fixtureSeeds = mkdtempSync(path.join(os.tmpdir(), 'oxide-bridge-factory-seeds-'));
mkdirSync(path.join(fixtureSeeds, 'dev/bridge-factories'), { recursive: true });
writeFileSync(
  path.join(fixtureSeeds, 'dev/bridge-factories/bfc-test.json'),
  `${JSON.stringify(seedDocument, null, 2)}\n`,
);
after(() => rmSync(fixtureSeeds, { recursive: true, force: true }));
const fakeGit = `#!/usr/bin/env node
const command = process.argv[2];
if (command === 'rev-parse') console.log(process.env.FAKE_COMMIT);
else if (command !== 'status' && command !== 'check-ignore') process.exit(2);
`;
const pin = (digit: string) => ({ address: `0x${digit.repeat(40)}`, codeHash: `0x${digit.repeat(64)}` });

test('a bridge factory seed names its L2, and may pin the attestation contracts', () => {
  const document = parseBridgeFactorySeedDocument(seedDocument);
  assert.deepEqual(document, seedDocument);
  assert.equal(bridgeFactorySeedBytes(document).toString(), `${JSON.stringify(seedDocument.deployment, null, 2)}\n`);
  const teeAttestation = { certManager: pin('a'), nitroValidator: pin('b') };
  const pinned = parseBridgeFactorySeedDocument({ deployment: { ...seedDocument.deployment, teeAttestation } });
  assert.deepEqual(pinned.deployment.teeAttestation, teeAttestation);
  assert.notEqual(bridgeFactorySeedSha256(pinned), bridgeFactorySeedSha256(document));

  assert.throws(
    () => parseBridgeFactorySeedDocument({ deployment: { ...seedDocument.deployment, owner: pin('a').address } }),
    /bridge factory seed has fields it must not carry: owner/,
  );
  assert.throws(
    () => parseBridgeFactorySeedDocument({ deployment: { ...seedDocument.deployment, hostRelease: 'enc-test' } }),
    /must not name a host release; the deploy takes the host release that its run built/,
  );
  assert.throws(
    () => parseBridgeFactorySeedDocument({ ...seedDocument, policies: {} }),
    /must contain only deployment/,
  );
  assert.throws(
    () =>
      parseBridgeFactorySeedDocument({
        deployment: { ...seedDocument.deployment, teeAttestation: { certManager: pin('a') } },
      }),
    /teeAttestation must contain certManager and nitroValidator/,
  );
});

test('a bridge factory seed may give the service and the policy of its L2 contracts', () => {
  const { verification } = readBridgeFactorySeedDocument('zkpassport', 'bfc-zkp1').deployment;
  assert.ok(verification);
  const parse = (value: unknown) =>
    parseBridgeFactorySeedDocument({ deployment: { ...seedDocument.deployment, verification: value } });
  const verified = parse(verification);
  assert.deepEqual(verified.deployment.verification, verification);
  assert.notEqual(bridgeFactorySeedSha256(verified), bridgeFactorySeedSha256(parseBridgeFactorySeedDocument(seedDocument)));
  const policy = (change: Record<string, unknown>) => ({ ...verification, policy: { ...verification.policy, ...change } });
  const service = (change: Record<string, unknown>) => ({
    ...verification,
    service: { ...verification.service, ...change },
  });
  for (const [value, error] of [
    [policy({ excludedCountries: [] }), /excludedCountries must be 1 to 16/],
    [policy({ excludedCountries: ['RUS', 'PRK'] }), /excludedCountries must be 1 to 16/],
    [policy({ excludedCountries: ['prk'] }), /excludedCountries must be 1 to 16/],
    [
      policy({ excludedCountries: Array.from({ length: 17 }, (_, i) => `A${String.fromCharCode(65 + i)}A`) }),
      /1 to 16/,
    ],
    [policy({ duration: '0' }), /duration is out of range/],
    [policy({ bindingPeriod: (2n ** 64n).toString() }), /bindingPeriod is out of range/],
    [policy({ enforceUniqueness: 'true' }), /invalid verification.policy.enforceUniqueness/],
    [policy({ extra: '1' }), /verification.policy must contain/],
    [service({ domain: 'https://zk.money' }), /invalid verification.service.domain/],
    [service({ devMode: 'false' }), /invalid verification.service.devMode/],
    [{ ...verification, depositLimit: '1000' }, /verification must contain service and policy/],
  ] as const)
    assert.throws(() => parse(value), error, JSON.stringify(value));
  // A binding period of 0 never ends.
  assert.equal(parse(policy({ bindingPeriod: '0' })).deployment.verification?.policy.bindingPeriod, '0');
});

test('no bridge seed file names a bridge factory: the run gives it', () => {
  for (const environment of readdirSync(seedsRoot)) {
    const bridges = path.join(seedsRoot, environment, 'bridges');
    if (!existsSync(bridges)) continue;
    for (const file of readdirSync(bridges)) {
      const seed = JSON.parse(readFileSync(path.join(bridges, file), 'utf8'));
      assert.equal('bridgeFactory' in seed.deployment, false, `${environment}/bridges/${file} names a bridge factory`);
    }
  }
});

test('the PCR0 hash is keccak256 of the PCR0 bytes and refuses a debug enclave', () => {
  // The value of `cast keccak` on the same 48 bytes.
  assert.equal(pcr0Hash(`${'00'.repeat(47)}01`), '0xce642b5e4d90d72039fd903b7a226462dfeac5f90d00a549582546217e4d4d93');
  assert.match(pcr0Hash(hostPcr0), /^0x[0-9a-f]{64}$/);
  assert.equal(pcr0Hash(hostPcr0), pcr0Hash(hostPcr0.toLowerCase()));
  assert.throws(() => pcr0Hash('0'.repeat(96)), /debug mode/);
  assert.throws(() => pcr0Hash('ab'), /invalid PCR0/);
});

function fixture(t: { after(fn: () => void): void }) {
  mkdirSync(path.join(root, 'dist'), { recursive: true });
  const output = mkdtempSync(path.join(root, 'dist/bridge-factory-test-'));
  const fake = mkdtempSync(path.join(os.tmpdir(), 'oxide-bridge-factory-s3-test-'));
  t.after(() => {
    rmSync(output, { recursive: true, force: true });
    rmSync(fake, { recursive: true, force: true });
  });
  const catalog = fakeAws(fake);
  writeFileSync(path.join(fake, 'bin', 'git'), fakeGit, { mode: 0o755 });
  const hostRef = catalog.add('deployments/host/enc-test', hostRelease('enc-test'));
  catalog.setCurrent('deployments/host/enc-test', hostRef);
  const seedRef = catalog.addBytes(
    'deployments/seeds/bridge-factories/bfc-test',
    bridgeFactorySeedBytes(parseBridgeFactorySeedDocument(seedDocument)),
  );
  const invoke = (command: string, args: string[], commit: string) =>
    spawnSync(
      process.execPath,
      command === 'publish' ? ['--input-type=module', '-e', publishScript, ...args] : [cli, command, ...args],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          ...catalog.env,
          FAKE_COMMIT: commit,
          OXIDE_SEEDS_DIR: fixtureSeeds,
          TARGET_ENVIRONMENT: 'dev',
          AWS_REGION: 'eu-west-2',
        },
      },
    );
  const facts = {
    stage: 'verified',
    environment: 'dev',
    bridgeFactoryId: 'bfc-test',
    workspace: 'dev__bfc-test',
    sourceCommit: 'a'.repeat(40),
    seed: seedRef,
    ...onChain,
    hostRelease: hostRef,
    pcr0: hostPcr0,
    pcr0Hash: pcr0Hash(hostPcr0),
    owner: `0x${'4'.repeat(40)}`,
    teeRegistry: `0x${'7'.repeat(40)}`,
    portalFactory: `0x${'6'.repeat(40)}`,
    certManager: `0x${'c'.repeat(40)}`,
    nitroValidator: `0x${'d'.repeat(40)}`,
    frozenNotesRefundVerifier: `0x${'e'.repeat(40)}`,
    frozenDepositsRefundVerifier: `0x${'f'.repeat(40)}`,
    unprocessedDepositRefundVerifier: `0x${'a'.repeat(40)}`,
    frozenNotesRefundVkSha256: '1'.repeat(64),
    frozenDepositsRefundVkSha256: '2'.repeat(64),
    unprocessedDepositRefundVkSha256: '3'.repeat(64),
    teeRegistryDeployment: proof('7'),
    portalFactoryDeployment: proof('6'),
  };
  const file = path.join(output, 'bridge-factory.json');
  const publish = (value: unknown, commit: string) => {
    writeFileSync(file, JSON.stringify(value));
    return invoke('publish', [file, bucket], commit);
  };
  return { catalog, output, invoke, publish, facts, hostRef, seedRef };
}

test('a bridge factory publishes one revision, and every value of it is fixed', t => {
  const { catalog, output, invoke, publish, facts } = fixture(t);
  const first = publish(facts, facts.sourceCommit);
  assert.equal(first.status, 0, first.stderr);
  const ref = JSON.parse(first.stdout);
  assert.match(ref.path, new RegExp(`^${factoryPrefix}[a-f0-9]{64}\\.json$`));
  const published = catalog.read(ref.path);
  assert.equal(published.kind, 'bridgeFactory');
  assert.equal(published.id, 'bfc-test');
  assert.deepEqual(published.requires, {});
  assert.equal('bridgeFactoryId' in published, false);
  assert.equal(readCurrentBridgeFactory(catalog, 'bfc-test')?.record.portalFactory, facts.portalFactory);

  const count = catalog.keys().length;
  const rerun = { ...facts, workspace: 'dev', sourceCommit: 'b'.repeat(40) };
  const again = publish(rerun, rerun.sourceCommit);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout), ref);
  assert.equal(catalog.keys().length, count, 'a rerun publishes nothing');

  for (const [field, value] of [
    ['portalFactory', `0x${'9'.repeat(40)}`],
    ['certManager', `0x${'9'.repeat(40)}`],
    ['frozenNotesRefundVkSha256', '9'.repeat(64)],
  ] as const) {
    const changed = publish({ ...rerun, [field]: value }, rerun.sourceCommit);
    assert.notEqual(changed.status, 0);
    assert.match(changed.stderr, new RegExp(`${field} is fixed for bfc-test`));
  }
  const otherPcr0 = 'CD'.repeat(48);
  for (const [value, message] of [
    [{ ...rerun, pcr0: otherPcr0, pcr0Hash: pcr0Hash(otherPcr0) }, /PCR0 differs from its host release/],
    [{ ...rerun, pcr0Hash: `0x${'5'.repeat(64)}` }, /PCR0 hash differs from its PCR0/],
    [{ ...rerun, rollupVersion: '1' }, /rollup version differs from its seed/],
    [{ ...rerun, l1ChainId: 1 }, /chain differs from the environment chain/],
    [{ ...rerun, workspace: 'dev__bfc-other' }, /workspace differs from its identity/],
    [{ ...rerun, workspace: 'devnext' }, /workspace differs from its identity/],
    [{ ...rerun, sourceCommit: 'c'.repeat(40) }, /source commit differs from clean HEAD/],
  ] as const) {
    const result = publish(value, rerun.sourceCommit);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
  }

  const refFile = path.join(output, 'ref.json');
  writeFileSync(refFile, first.stdout);
  const fetched = path.join(output, 'fetched.json');
  const download = invoke('fetch_bridge_factory', [refFile, fetched, bucket], rerun.sourceCommit);
  assert.equal(download.status, 0, download.stderr);
  assert.deepEqual(JSON.parse(readFileSync(fetched, 'utf8')), published);
});

test('the root publishes the L2 contracts of a bridge factory in its record, and a rerun keeps them', t => {
  const { catalog, publish, facts, hostRef, seedRef } = fixture(t);
  const contract = (digit: string) => ({
    address: `0x${digit.repeat(64)}`,
    classId: `0x${'1'.repeat(64)}`,
    salt: `0x${'2'.repeat(64)}`,
    initializationHash: `0x${'3'.repeat(64)}`,
  });
  const verification = {
    owner: `0x${'1'.repeat(64)}`,
    credentials: contract('c'),
    depositAuth: contract('d'),
    policyId: 0,
    tier: 0,
  };
  // The result of the bridgeFactory module of the root, and the evidence of prepare_root_inputs.
  const unit = {
    contract: Object.fromEntries(
      [
        'teeRegistry',
        'portalFactory',
        'certManager',
        'nitroValidator',
        'frozenNotesVerifier',
        'frozenDepositsVerifier',
        'unprocessedDepositVerifier',
      ].map((name, index) => [name, { address: `0x${String(index + 1).repeat(40)}` }]),
    ),
  } as never;
  const evidence = {
    environment: 'dev',
    bridgeFactoryId: 'bfc-test',
    genesisHash: facts.l1GenesisHash,
    rollupVersion: facts.rollupVersion,
    rollup: facts.rollup,
    hostRelease: hostRef,
    pcr0: facts.pcr0,
    pcr0Hash: facts.pcr0Hash,
    owner: facts.owner,
    verification,
  };
  const run = (sourceCommit: string) =>
    publish(
      bridgeFactoryFacts({
        evidence,
        unit,
        seed: seedRef,
        chainId: facts.l1ChainId,
        vks: { frozenNotes: '1'.repeat(64), frozenDeposits: '2'.repeat(64), unprocessedDeposit: '3'.repeat(64) },
        sourceCommit,
        proofOf: (_contract, name) => proof(name === 'TeeRegistry' ? '7' : '6'),
      }),
      sourceCommit,
    );
  const first = run('a'.repeat(40));
  assert.equal(first.status, 0, first.stderr);
  const again = run('b'.repeat(40));
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, first.stdout, 'a rerun publishes nothing');
  assert.deepEqual(readCurrentBridgeFactory(catalog, 'bfc-test')?.record.verification, verification);
});

test('a receipt whose PCR0 differs from its host release is refused', t => {
  const { catalog, publish, facts } = fixture(t);
  const otherPcr0 = 'CD'.repeat(48);
  const otherHost = catalog.add('deployments/host/enc-test', hostRelease('enc-test', { pcr0: otherPcr0 }));
  const result = publish({ ...facts, hostRelease: otherHost }, facts.sourceCommit);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /bridge factory PCR0 differs from its host release/);
});

test('a bridge factory record pins its host release by reference and its PCR0 by value', () => {
  const store = memoryStore();
  const hostRef = store.add('deployments/host/enc-test', hostRelease('enc-test'));
  const seedRef = store.add('deployments/seeds/bridge-factories/bfc-v1', seedDocument.deployment);
  const candidate = {
    stage: 'verified',
    requires: {},
    workspace: 'dev__bfc-v1',
    sourceCommit: 'a'.repeat(40),
    seed: seedRef,
    ...onChain,
    hostRelease: hostRef,
    pcr0: hostPcr0,
    pcr0Hash: pcr0Hash(hostPcr0),
    owner: `0x${'4'.repeat(40)}`,
    teeRegistry: `0x${'7'.repeat(40)}`,
    portalFactory: `0x${'6'.repeat(40)}`,
    certManager: `0x${'c'.repeat(40)}`,
    nitroValidator: `0x${'d'.repeat(40)}`,
    frozenNotesRefundVerifier: `0x${'e'.repeat(40)}`,
    frozenDepositsRefundVerifier: `0x${'f'.repeat(40)}`,
    unprocessedDepositRefundVerifier: `0x${'a'.repeat(40)}`,
    frozenNotesRefundVkSha256: '1'.repeat(64),
    frozenDepositsRefundVkSha256: '2'.repeat(64),
    unprocessedDepositRefundVkSha256: '3'.repeat(64),
    teeRegistryDeployment: proof('7'),
    portalFactoryDeployment: proof('6'),
  };
  store.addRecord(bridgeFactoryUnit, 'bfc-v1', candidate);
  const fixed = bridgeFactoryUnit.fixed(readCurrentBridgeFactory(store, 'bfc-v1')!.record);
  assert.equal('workspace' in fixed || 'sourceCommit' in fixed, false);
  for (const field of ['hostRelease', 'pcr0', 'pcr0Hash', 'owner', 'teeRegistry', 'portalFactory']) {
    assert.ok(field in fixed, `${field} is fixed`);
  }
  assert.throws(
    () => store.addRecord(bridgeFactoryUnit, 'bfc-v1', { ...candidate, pcr0: 'xyz' }, { current: false }),
    /invalid pcr0/,
  );
});
