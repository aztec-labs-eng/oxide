import { Fr } from '@aztec-labs/aztec.js/fields';

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { bridgeFactoryUnit, readCurrentBridgeFactory } from '../bridge_factory/bridge_factory_receipt.js';
import {
  bridgeFactorySeedBytes,
  bridgeFactorySeedSha256,
  parseBridgeFactorySeedDocument,
} from '../bridge_factory/parse_bridge_factory_seed.js';
import { root } from '../lib/commands.js';
import { pcr0Hash } from '../lib/release_schema.js';
import { fakeAws, hostPcr0, hostRelease, l2, memoryStore, onChain, proof, verificationSeed } from './fixtures.js';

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
    /bridge factory seed document must contain deployment, and can contain verification/,
  );
  assert.throws(
    () =>
      parseBridgeFactorySeedDocument({
        deployment: { ...seedDocument.deployment, teeAttestation: { certManager: pin('a') } },
      }),
    /teeAttestation must contain only certManager and nitroValidator/,
  );
});

test('a bridge factory seed may give the providers, the policies and the tiers of its L2 contracts', () => {
  const verification = verificationSeed;
  const parse = (value: unknown) => parseBridgeFactorySeedDocument({ ...seedDocument, verification: value });
  const verified = parse(verification);
  assert.deepEqual(verified.verification, verification);
  // The published seed has only the deployment values, so the lists can grow and the bridge factory keeps its seed.
  assert.equal(bridgeFactorySeedSha256(verified), bridgeFactorySeedSha256(parseBridgeFactorySeedDocument(seedDocument)));
  assert.throws(
    () => parseBridgeFactorySeedDocument({ deployment: { ...seedDocument.deployment, verification } }),
    /bridge factory seed has fields it must not carry: verification/,
  );
  const [provider] = verification.providers;
  const [first] = provider!.policies;
  const policy = (change: Record<string, unknown>) => ({
    ...verification,
    providers: [{ ...provider, policies: [{ ...first, ...change }] }],
  });
  const requirements = (change: Record<string, unknown>) => policy({ requirements: { ...first!.requirements, ...change } });
  // AAA, AAB and so on.
  const countries = (count: number) =>
    Array.from({ length: count }, (_, i) => `A${String.fromCharCode(65 + i / 26, 65 + (i % 26))}`);
  const service = (change: Record<string, unknown>) => ({
    ...verification,
    providers: [{ ...provider, service: { ...provider!.service, ...change } }],
  });
  const tiers = (value: unknown) => ({ ...verification, tiers: value });
  for (const [value, error] of [
    [requirements({ excludedCountries: ['RUS', 'PRK'] }), /excludedCountries must be ISO alpha-3 codes in ascending order/],
    [requirements({ includedCountries: ['deu'] }), /includedCountries must be ISO alpha-3 codes in ascending order/],
    [requirements({ includedCountries: ['DEU'], excludedCountries: countries(155) }), /at most 155 countries/],
    [requirements({ minimumAge: 100 }), /minimumAge must be 0 to 99/],
    [requirements({ sanctions: 'loose' }), /sanctions must be none, normal, strict/],
    [requirements({ faceMatch: true }), /faceMatch must be none, regular, strict/],
    [requirements({ methods: ['camera'] }), /methods must be chip, aadhaar/],
    [requirements({ faceMatch: 'regular' }), /enforceUniqueness needs the faceMatch strict/],
    [
      policy({ requirements: { ...first!.requirements, faceMatch: 'none', methods: ['aadhaar'] }, enforceUniqueness: false }),
      /the method aadhaar needs the faceMatch strict/,
    ],
    [requirements({ methods: ['aadhaar'] }), /the method aadhaar allows no country list/],
    [policy({ salt: (2n ** 128n).toString() }), /salt is out of range/],
    [{ ...verification, providers: [{ ...provider, policies: [first, first] }] }, /two policies with one salt/],
    [policy({ duration: (2n ** 64n).toString() }), /duration is out of range/],
    [policy({ enforceUniqueness: 'true' }), /invalid verification.providers\[0\].policies\[0\].enforceUniqueness/],
    [policy({ extra: '1' }), /verification.providers\[0\].policies\[0\] must contain/],
    [service({ domain: 'https://zk.money' }), /invalid verification.providers\[0\].service.domain/],
    [service({ devMode: 'false' }), /invalid verification.providers\[0\].service.devMode/],
    [{ ...verification, providers: [] }, /verification.providers must be a list with at least one entry/],
    [{ ...verification, providers: [{ ...provider, policies: [] }] }, /policies must be a list with at least one entry/],
    [tiers([]), /verification.tiers must be a list with at least one entry/],
    [tiers([{ provider: 1, policy: 0 }]), /tiers\[0\] names a policy that the providers do not have/],
    [tiers([{ provider: 0, policy: 1 }]), /tiers\[0\] names a policy that the providers do not have/],
    [tiers([{ provider: '0', policy: 0 }]), /tiers\[0\] must name a provider and a policy by their indices/],
    [{ ...verification, depositLimit: '1000' }, /verification must contain only providers and tiers/],
  ] as const)
    assert.throws(() => parse(value), error, JSON.stringify(value));
  // A policy without the one-account rule can ask for no face match, and an Aadhaar satisfies a policy with a strict one.
  for (const value of [
    policy({ requirements: { ...first!.requirements, faceMatch: 'none' }, enforceUniqueness: false }),
    requirements({ methods: ['aadhaar'], excludedCountries: [] }),
  ])
    assert.deepEqual(parse(value).verification, value);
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
  return { catalog, output, invoke, publish, facts, hostRef };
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
