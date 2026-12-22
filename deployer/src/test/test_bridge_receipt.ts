import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { bridgeFacts, bridgeUnit } from '../bridge/bridge_receipt.js';
import {
  deploymentSeedBytes,
  deploymentSeedSha256,
  parseSeedFile,
  readSeedDocument,
  withBridgeFactory,
} from '../bridge/parse_bridge_seed.js';
import { bridgeL2Evidence } from '../bridge/prepare_bridge_inputs.js';
import { bridgeFactoryFacts, bridgeFactoryUnit } from '../bridge_factory/bridge_factory_receipt.js';
import {
  bridgeFactorySeedBytes,
  parseBridgeFactorySeedDocument,
} from '../bridge_factory/parse_bridge_factory_seed.js';
import { parseRootL2Results, rootBindings, rootL2Results } from '../deployment/prepare_root_bindings.js';
import { root } from '../lib/commands.js';
import { pcr0Hash } from '../lib/release_schema.js';
import type { CatalogRef } from '../lib/s3_catalog_store.js';
import { canonicalSha256 } from '../lib/unit_record.js';
import {
  addBridgeFactory,
  bridgeCandidate,
  bridgeFactoryCandidate,
  dependsOn,
  fakeAws,
  gadgetBridgeFields,
  hostPcr0,
  hostRelease,
  l2,
  limitedBridge,
  verifiedFactory,
} from './fixtures.js';

type Json = Record<string, unknown>;

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
// Publishes the facts of a bridge, or of a bridge factory when the third argument is "bridgeFactory".
const publishScript = `
import { readFileSync } from 'node:fs';
import { publishBridgeFacts } from ${JSON.stringify(new URL('../bridge/bridge_receipt.js', import.meta.url).href)};
import { publishBridgeFactoryFacts } from ${JSON.stringify(new URL('../bridge_factory/bridge_factory_receipt.js', import.meta.url).href)};
const publish = process.argv[3] === 'bridgeFactory' ? publishBridgeFactoryFacts : publishBridgeFacts;
console.log(JSON.stringify(await publish(JSON.parse(readFileSync(process.argv[1], 'utf8')), process.argv[2])));
process.exit(0);
`;

const chain = JSON.parse(readFileSync(path.join(root, 'environments/profiles/dev.json'), 'utf8')).chain;
const bucket = 'oxide-releases-dev-test';
const bridgePrefix = 'oxide-poc/dev/deployments/bridge/brg-v1/';
const seedDirectory = path.join(root, 'environments/deployments/seeds/dev/bridges');
// The test seeds live in a temporary copy of the seeds tree, so a failed run leaves nothing in the source tree.
const fixtureSeeds = mkdtempSync(path.join(os.tmpdir(), 'oxide-bridge-receipt-seeds-'));
cpSync(path.join(root, 'environments/deployments/seeds'), fixtureSeeds, { recursive: true });
copyFileSync(path.join(seedDirectory, 'example.json'), path.join(fixtureSeeds, 'dev/bridges/brg-v1.json'));
// The bridge factory bfc-vf1 has L2 contracts, and its bridge brg-vl1 has a deposit limit at its Portal.
const verifiedFactorySeed = { deployment: { rollupVersion: l2.rollupVersion }, verification: verifiedFactory.seed };
writeFileSync(path.join(fixtureSeeds, 'dev/bridge-factories/bfc-vf1.json'), JSON.stringify(verifiedFactorySeed));
const limitedSeed = {
  ...JSON.parse(readFileSync(path.join(seedDirectory, 'example.json'), 'utf8')),
  verification: { depositLimits: limitedBridge.depositLimits },
};
writeFileSync(path.join(fixtureSeeds, 'dev/bridges/brg-vl1.json'), JSON.stringify(limitedSeed));
after(() => rmSync(fixtureSeeds, { recursive: true, force: true }));
const fakeGit = `#!/usr/bin/env node
const command = process.argv[2];
if (command === 'rev-parse') console.log(process.env.FAKE_COMMIT);
else if (command === 'status' && process.env.FAKE_DIRTY === '1') console.log(' M source.ts');
else if (command !== 'status' && command !== 'check-ignore') process.exit(2);
`;
const proof = (digit: string) => ({
  blockNumber: '11796733',
  transactionHash: `0x${digit.repeat(64)}`,
  blockHash: `0x${'c'.repeat(64)}`,
  codeHash: `0x${digit.repeat(64)}`,
});

function fixture(t: { after(fn: () => void): void }) {
  mkdirSync(path.join(root, 'dist'), { recursive: true });
  const output = mkdtempSync(path.join(root, 'dist/bridge-receipt-test-'));
  const fake = mkdtempSync(path.join(os.tmpdir(), 'oxide-bridge-s3-test-'));
  t.after(() => {
    rmSync(output, { recursive: true, force: true });
    rmSync(fake, { recursive: true, force: true });
  });
  const catalog = fakeAws(fake);
  writeFileSync(path.join(fake, 'bin', 'git'), fakeGit, { mode: 0o755 });
  const seedRef = catalog.addBytes(
    'deployments/seeds/bridges/brg-v1',
    deploymentSeedBytes(readSeedDocument('dev', 'example', 'bfc-v1')),
  );
  const hostRef = catalog.add('deployments/host/enc-test', hostRelease('enc-test'));
  const factory = ({ record, seed }: { record?: Json; seed?: Json } = {}) =>
    addBridgeFactory(catalog, 'bfc-v1', hostRef, record, seed);
  const objects = () => catalog.keys();
  const stored = (key: string): Record<string, unknown> => catalog.read(key);
  const invoke = (command: string, args: string[], commit: string, dirty = false) =>
    spawnSync(
      process.execPath,
      command === 'publish' ? ['--input-type=module', '-e', publishScript, ...args] : [cli, command, ...args],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          ...catalog.env,
          FAKE_COMMIT: commit,
          FAKE_DIRTY: dirty ? '1' : '0',
          TARGET_ENVIRONMENT: 'dev',
          AWS_REGION: 'eu-west-2',
          OXIDE_SEEDS_DIR: fixtureSeeds,
        },
      },
    );
  const candidate = path.join(output, 'bridge.json');
  const publish = (value: unknown, commit: string, dirty = false) => {
    writeFileSync(candidate, JSON.stringify(value));
    return invoke('publish', [candidate, bucket], commit, dirty);
  };
  const publishFactory = (value: unknown, commit: string) => {
    writeFileSync(candidate, JSON.stringify(value));
    return invoke('publish', [candidate, bucket, 'bridgeFactory'], commit);
  };
  const receipt = {
    stage: 'verified',
    environment: 'dev',
    bridgeId: 'brg-v1',
    workspace: 'dev__brg-v1',
    sourceCommit: 'a'.repeat(40),
    seed: seedRef,
    l1ChainId: chain.chainId,
    l1GenesisHash: chain.genesisHash,
    rollupVersion: l2.rollupVersion,
    rollup: l2.rollup,
    portal: `0x${'2'.repeat(40)}`,
    token: `0x${'3'.repeat(64)}`,
    txAmountCap: '5166000000000000000000',
    teeRegistry: `0x${'7'.repeat(40)}`,
    portalFactory: `0x${'6'.repeat(40)}`,
    firstProverProofSubmitter: `0x${'8'.repeat(40)}`,
    // The refund verifiers and keys of the bridge factory fixture.
    frozenNotesRefundVerifier: `0x${'e'.repeat(40)}`,
    frozenDepositsRefundVerifier: `0x${'f'.repeat(40)}`,
    unprocessedDepositRefundVerifier: `0x${'A'.repeat(40)}`,
    frozenNotesRefundVkSha256: '1'.repeat(64),
    frozenDepositsRefundVkSha256: '2'.repeat(64),
    unprocessedDepositRefundVkSha256: '3'.repeat(64),
    l2Deployment: {
      action: 'published',
      address: `0x${'3'.repeat(64)}`,
      txHash: `0x${'5'.repeat(64)}`,
      classId: `0x${'a'.repeat(64)}`,
      immutables: {
        portal: `0x${'2'.repeat(40)}`,
        teeRegistry: `0x${'7'.repeat(40)}`,
        name: 'Oxide Dev',
        symbol: 'OXIDE',
        decimals: 18,
        maxNoteAmount: '5166000000000000000000',
      },
      immutablesHash: `0x${'6'.repeat(64)}`,
      locked: true,
      verifiedAt: 'checkpointed',
    },
    portalDeployment: proof('b'),
    peripheryDeployment: {
      firstProverProofSubmitter: proof('8'),
    },
    l2Artifact: {
      path: `oxide-poc/dev/artifacts/contracts/l2-token/${'e'.repeat(64)}/OxideToken.json`,
      sha256: 'e'.repeat(64),
      classId: `0x${'a'.repeat(64)}`,
    },
  };
  const rerun = {
    ...receipt,
    sourceCommit: 'd'.repeat(40),
    workspace: 'dev',
    l2Deployment: { ...receipt.l2Deployment, action: 'reused', txHash: undefined },
  };
  return { catalog, output, objects, stored, invoke, publish, publishFactory, receipt, rerun, factory, hostRef };
}

test('a bridge publishes its first bridge revision once and reruns reuse it', t => {
  const { output, objects, stored, invoke, publish, receipt, rerun, factory } = fixture(t);
  const orphan = publish(receipt, receipt.sourceCommit);
  assert.notEqual(orphan.status, 0);
  assert.match(orphan.stderr, /bridge factory bfc-v1 has no revision/);
  const factoryRef = factory().ref;
  const first = publish(receipt, receipt.sourceCommit);
  assert.equal(first.status, 0, first.stderr);
  const ref = JSON.parse(first.stdout);
  assert.match(ref.path, new RegExp(`^${bridgePrefix}[a-f0-9]{64}\\.json$`));
  assert.deepEqual(stored(`${bridgePrefix}current.json`), ref);
  const published = stored(ref.path);
  assert.equal(published.kind, 'bridge');
  assert.equal(published.id, 'brg-v1');
  assert.equal('bridgeId' in published, false);
  assert.deepEqual(Object.keys(published.requires as object), ['bridgeFactory']);
  const requires = published.requires as Record<string, Record<string, unknown>>;
  assert.equal(requires.bridgeFactory!.pin, 'identity');
  assert.equal(requires.bridgeFactory!.id, 'bfc-v1');
  assert.deepEqual(requires.bridgeFactory!.ref, factoryRef);
  assert.equal('initialization' in published, false);
  assert.equal(published.previous, null);
  assert.equal(published.legacyClaimFpc, null);
  assert.match(String(published.anchorSha256), /^[a-f0-9]{64}$/);

  const count = objects().length;
  const again = publish(rerun, rerun.sourceCommit);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout), ref);
  assert.equal(objects().length, count, 'a rerun publishes nothing');
  for (const workspace of ['devnext', 'dev__brg-other']) {
    const invalid = publish({ ...rerun, workspace }, rerun.sourceCommit);
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /workspace differs from bridge identity/);
  }

  // A rebuilt token artifact with the same class keeps the first artifact pinned.
  const rebuilt = {
    ...rerun,
    l2Artifact: {
      ...rerun.l2Artifact,
      path: `oxide-poc/dev/artifacts/contracts/l2-token/${'f'.repeat(64)}/OxideToken.json`,
      sha256: 'f'.repeat(64),
    },
  };
  const sameClass = publish(rebuilt, rerun.sourceCommit);
  assert.equal(sameClass.status, 0, sameClass.stderr);
  assert.deepEqual(JSON.parse(sameClass.stdout), ref);

  for (const field of ['firstProverProofSubmitter', 'teeRegistry', 'txAmountCap', 'peripheryDeployment'] as const) {
    const { [field]: _omitted, ...missing } = rerun;
    const result = publish(missing, rerun.sourceCommit);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(field));
  }
  // The receipt must record its environment's L1, the L2 its seed chose, and the rollup its ID is fixed to.
  for (const [field, value, message] of [
    ['l1ChainId', 1, /bridge receipt chain differs from the environment chain/],
    ['rollupVersion', '1', /bridge receipt rollup version differs from its seed/],
    ['rollup', `0x${'9'.repeat(40)}`, /bridge and bridge factory serve different L2s/],
    ['txAmountCap', '1', /L2 token max note amount differs from the Portal cap/],
  ] as const) {
    const elsewhere = publish({ ...rerun, [field]: value }, rerun.sourceCommit);
    assert.notEqual(elsewhere.status, 0);
    assert.match(elsewhere.stderr, message);
  }
  const missingSeed = publish(
    { ...rerun, seed: { path: rerun.seed.path.replace(rerun.seed.sha256, '0'.repeat(64)), sha256: '0'.repeat(64) } },
    rerun.sourceCommit,
  );
  assert.notEqual(missingSeed.status, 0);
  assert.match(missingSeed.stderr, /NoSuchKey|get-object/);
  // The Portal, its verifiers and the token come from the seed's bridge factory and the checked-in token metadata.
  for (const [value, message] of [
    [
      { ...rerun, frozenNotesRefundVkSha256: '7'.repeat(64) },
      /bridge frozenNotesRefundVkSha256 differs from its bridge factory/,
    ],
    [{ ...rerun, portalFactory: `0x${'9'.repeat(40)}` }, /bridge portalFactory differs from its bridge factory/],
    // The bridge factory has no DepositAuth, so the Portal names none.
    [{ ...rerun, depositAuth: `0x${'9'.repeat(64)}` }, /bridge depositAuth differs from its seed and bridge factory/],
    [
      {
        ...rerun,
        l2Deployment: { ...rerun.l2Deployment, immutables: { ...rerun.l2Deployment.immutables, symbol: 'X' } },
      },
      /L2 token metadata differs from the checked-in seed/,
    ],
    [
      { ...rerun, l2Deployment: { ...rerun.l2Deployment, locked: false } },
      /L2 token has not locked its class-update delay/,
    ],
  ] as const) {
    const result = publish(value, rerun.sourceCommit);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
  }
  const dirty = publish(rerun, rerun.sourceCommit, true);
  assert.notEqual(dirty.status, 0);
  assert.match(dirty.stderr, /clean, committed source tree/);

  const refFile = path.join(output, 'bridge-ref.json');
  writeFileSync(refFile, first.stdout);
  const fetched = path.join(output, 'fetched.json');
  const download = invoke('fetch_bridge_receipt', [refFile, fetched, bucket], rerun.sourceCommit);
  assert.equal(download.status, 0, download.stderr);
  assert.deepEqual(JSON.parse(readFileSync(fetched, 'utf8')), published);
  const badRef = path.join(output, 'bad-ref.json');
  writeFileSync(badRef, JSON.stringify({ ...ref, sha256: '0'.repeat(64) }));
  const tampered = invoke('fetch_bridge_receipt', [badRef, path.join(output, 'bad.json'), bucket], rerun.sourceCommit);
  assert.notEqual(tampered.status, 0);
  assert.match(tampered.stderr, /content addressed|SHA256/);
});

test('a periphery change publishes a revision that keeps the fixed facts', t => {
  const { stored, publish, receipt, rerun, factory } = fixture(t);
  factory();
  const first = JSON.parse(publish(receipt, receipt.sourceCommit).stdout);
  const submitter = `0x${'5'.repeat(40)}`;
  const revised = {
    ...rerun,
    firstProverProofSubmitter: submitter,
    peripheryDeployment: { ...rerun.peripheryDeployment, firstProverProofSubmitter: proof('5') },
  };
  const second = publish(revised, rerun.sourceCommit);
  assert.equal(second.status, 0, second.stderr);
  const ref = JSON.parse(second.stdout);
  assert.notDeepEqual(ref, first);
  assert.deepEqual(stored(`${bridgePrefix}current.json`), ref);
  const revision = stored(ref.path);
  const original = stored(first.path);
  assert.equal(revision.firstProverProofSubmitter, submitter);
  assert.equal(revision.sourceCommit, rerun.sourceCommit);
  assert.deepEqual(revision.previous, first);
  assert.equal(revision.anchorSha256, original.anchorSha256);
  assert.deepEqual(revision.l2Deployment, original.l2Deployment, 'the first run stays the token evidence');
  assert.equal(revision.workspace, original.workspace);
  assert.deepEqual(revision.requires, original.requires);
  const repeated = publish(revised, rerun.sourceCommit);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.deepEqual(JSON.parse(repeated.stdout), ref);

  const otherPortal = `0x${'9'.repeat(40)}`;
  const moved = publish(
    {
      ...revised,
      portal: otherPortal,
      l2Deployment: {
        ...revised.l2Deployment,
        immutables: { ...revised.l2Deployment.immutables, portal: otherPortal },
      },
    },
    rerun.sourceCommit,
  );
  assert.notEqual(moved.status, 0);
  assert.match(moved.stderr, /portal is fixed for brg-v1/);
  const newClass = publish(
    {
      ...revised,
      l2Artifact: { ...revised.l2Artifact, classId: `0x${'b'.repeat(64)}` },
      l2Deployment: { ...revised.l2Deployment, classId: `0x${'b'.repeat(64)}` },
    },
    rerun.sourceCommit,
  );
  assert.notEqual(newClass.status, 0);
  assert.match(newClass.stderr, /l2Artifact is fixed/);
});

test('a revision with the gadgets still parses, stays current while its kept contracts stay, and a change drops them', t => {
  const { catalog, stored, publish, receipt, rerun, factory } = fixture(t);
  const factoryRef = factory().ref;
  const { stage: _stage, environment: _environment, bridgeId: _bridgeId, ...body } = receipt;
  // A record as the code before the split wrote it: the gadgets, their ClaimFPC and the pricing calls.
  const first = catalog.addRecord(bridgeUnit, 'brg-v1', {
    ...gadgetBridgeFields({ ...body, legacyClaimFpc: null }),
    stage: 'verified',
    requires: { bridgeFactory: dependsOn(catalog, 'identity', factoryRef) },
  });
  const original = stored(first.path);
  assert.equal(original.fpcFunder, `0x${'b'.repeat(40)}`);
  assert.equal('legacyClaimFpc' in original, false);

  // The slim root keeps the FirstProverProofSubmitter, so the current revision stays.
  const kept = publish(rerun, rerun.sourceCommit);
  assert.equal(kept.status, 0, kept.stderr);
  assert.deepEqual(JSON.parse(kept.stdout), first);
  assert.deepEqual(stored(`${bridgePrefix}current.json`), first);

  // A change of a kept contract publishes a revision without the gadgets, with the anchor of the bridge.
  const submitter = `0x${'5'.repeat(40)}`;
  const changed = publish(
    {
      ...rerun,
      firstProverProofSubmitter: submitter,
      peripheryDeployment: { ...rerun.peripheryDeployment, firstProverProofSubmitter: proof('5') },
    },
    rerun.sourceCommit,
  );
  assert.equal(changed.status, 0, changed.stderr);
  const revision = stored(JSON.parse(changed.stdout).path);
  assert.deepEqual(revision.previous, first);
  assert.equal(revision.anchorSha256, original.anchorSha256);
  assert.equal(revision.firstProverProofSubmitter, submitter);
  for (const field of [
    'proverSubsidy',
    'ownerCalls',
    'fpcFunder',
    'claimFpc',
    'plainWithdrawalExecutor',
    'withdrawalSubsidy',
    'withdrawalPriceFeed',
    'stablecoinWithdrawalExecutor',
    'stablecoinWithdrawalSubsidy',
    'retiredExecutors',
  ])
    assert.equal(field in revision, false, `a new revision drops ${field}`);
  assert.deepEqual(Object.keys(revision.peripheryDeployment as object), ['firstProverProofSubmitter']);
});

test('a bridge published while the ClaimFPC was fixed keeps its first ClaimFPC in its anchor', t => {
  const { catalog, stored, publish, receipt, rerun, factory } = fixture(t);
  const factoryRef = factory().ref;
  const legacyClaimFpc = {
    beneficiary: `0x${'7'.repeat(64)}`,
    classId: `0x${'8'.repeat(64)}`,
    salt: `0x${'9'.repeat(64)}`,
  };
  const { stage: _stage, environment: _environment, bridgeId: _bridgeId, ...body } = receipt;
  // A record as the earlier code wrote it: no password hash, no legacyClaimFpc.
  const first = catalog.addRecord(bridgeUnit, 'brg-v1', {
    ...gadgetBridgeFields({ ...body, legacyClaimFpc: null }),
    claimFpc: legacyClaimFpc,
    stage: 'verified',
    requires: { bridgeFactory: dependsOn(catalog, 'identity', factoryRef) },
  });
  const original = stored(first.path);
  assert.equal('legacyClaimFpc' in original, false);
  assert.deepEqual((bridgeUnit.fixed(original as never) as { claimFpc: unknown }).claimFpc, legacyClaimFpc);

  const submitter = `0x${'5'.repeat(40)}`;
  const result = publish(
    {
      ...rerun,
      firstProverProofSubmitter: submitter,
      peripheryDeployment: { ...rerun.peripheryDeployment, firstProverProofSubmitter: proof('5') },
    },
    rerun.sourceCommit,
  );
  assert.equal(result.status, 0, result.stderr);
  const revision = stored(JSON.parse(result.stdout).path);
  assert.deepEqual(revision.previous, first);
  assert.equal('claimFpc' in revision, false);
  assert.deepEqual(revision.legacyClaimFpc, legacyClaimFpc);
  assert.equal(revision.anchorSha256, original.anchorSha256);
});

test('a deposit limit set after the first run publishes a revision of the same bridge, which keeps it', t => {
  const { stored, publish, receipt, rerun, factory } = fixture(t);
  factory({ record: verifiedFactory.record });
  const { depositAuth } = limitedBridge;
  const first = JSON.parse(publish({ ...receipt, depositAuth }, receipt.sourceCommit).stdout);
  const second = publish({ ...rerun, ...limitedBridge }, rerun.sourceCommit);
  assert.equal(second.status, 0, second.stderr);
  const revision = stored(JSON.parse(second.stdout).path);
  assert.deepEqual(revision.previous, first);
  assert.equal(revision.anchorSha256, stored(first.path).anchorSha256);
  assert.deepEqual(revision.depositLimits, limitedBridge.depositLimits);
  // The limit stays on the L2, so facts without it, such as those of an older run, cannot publish.
  const stale = publish({ ...rerun, depositAuth }, rerun.sourceCommit);
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /recorded the limit 1000 of tier 0, and these facts do not have it; a limit is set once/);
});

// The facts of bridge factory bfc-vf1 that publish_root_records gives, with the L2 contracts `verification`, from the
// contracts that the bridgeFactory module of the root deployed.
function verifiedFactoryFacts(
  receipt: ReturnType<typeof fixture>['receipt'],
  hostRef: CatalogRef,
  seed: CatalogRef,
  verification: unknown,
  sourceCommit: string,
) {
  const unit = {
    contract: Object.fromEntries(
      Object.entries({
        teeRegistry: receipt.teeRegistry,
        portalFactory: receipt.portalFactory,
        certManager: `0x${'c'.repeat(40)}`,
        nitroValidator: `0x${'d'.repeat(40)}`,
        frozenNotesVerifier: receipt.frozenNotesRefundVerifier,
        frozenDepositsVerifier: receipt.frozenDepositsRefundVerifier,
        unprocessedDepositVerifier: receipt.unprocessedDepositRefundVerifier,
      }).map(([name, value]) => [name, { address: value }]),
    ),
  } as never;
  return bridgeFactoryFacts({
    evidence: {
      environment: 'dev',
      bridgeFactoryId: 'bfc-vf1',
      genesisHash: chain.genesisHash,
      rollupVersion: l2.rollupVersion,
      rollup: l2.rollup,
      hostRelease: hostRef,
      pcr0: hostPcr0,
      pcr0Hash: pcr0Hash(hostPcr0),
      owner: `0x${'4'.repeat(40)}`,
      ...(verification ? { verification } : {}),
    },
    unit,
    seed,
    chainId: chain.chainId,
    vks: {
      frozenNotes: receipt.frozenNotesRefundVkSha256,
      frozenDeposits: receipt.frozenDepositsRefundVkSha256,
      unprocessedDeposit: receipt.unprocessedDepositRefundVkSha256,
    },
    sourceCommit,
    proofOf: (_contract, name) => proof(name === 'TeeRegistry' ? '7' : '6'),
  });
}

test('the root takes the L2 contracts of its bridge factory and the deposit limit of a bridge to their records', t => {
  const { catalog, objects, stored, publish, publishFactory, receipt, hostRef } = fixture(t);
  const factorySeed = catalog.addBytes(
    'deployments/seeds/bridge-factories/bfc-vf1',
    bridgeFactorySeedBytes(parseBridgeFactorySeedDocument(verifiedFactorySeed)),
  );
  const document = withBridgeFactory(parseSeedFile(limitedSeed), 'bfc-vf1');
  const bridgeSeed = catalog.addBytes('deployments/seeds/bridges/brg-vl1', deploymentSeedBytes(document));
  const { verification } = verifiedFactory.record;
  const { address, classId, immutables, immutablesHash } = receipt.l2Deployment;
  // The predictions of predict_root_bindings, and the L2 step of publish_root_l2, which set the limit at the Portal.
  const predicted = {
    bridgeFactory: {},
    bridgeFactoryL2: { verification },
    bridges: {
      dai: {
        id: 'brg-vl1',
        seedSha256: deploymentSeedSha256(document),
        portal: receipt.portal,
        portalInitcodeHash: `0x${'4'.repeat(64)}`,
        depositAuth: limitedBridge.depositAuth,
        l2Token: receipt.token,
        l2Deployment: { address, classId, immutables, immutablesHash },
      },
    },
  };
  const l2Step = { verification, depositLimits: { dai: limitedBridge.depositLimits } };
  // The contracts that the bridge module of the root deployed.
  const bridgeModule = { contract: { firstProverProofSubmitter: { address: receipt.firstProverProofSubmitter } } } as never;
  const run = (sourceCommit: string) => {
    // publish_root_l2 writes the L2 results, and prepare_root_bindings reads them.
    const results = JSON.parse(JSON.stringify(rootL2Results(l2Step, { dai: receipt.l2Deployment })));
    const bindings = rootBindings(predicted, parseRootL2Results(results));
    // prepare_root_inputs: it also checks that the bound L2 contracts are those that the seed gives and that they are
    // published, which needs the built L2 contracts and the L2.
    const bound = bindings.bridgeFactoryL2?.verification;
    const binding = bindings.bridges.dai!;
    const factory = verifiedFactoryFacts(receipt, hostRef, factorySeed, bound, sourceCommit);
    const bridge = bridgeFacts({
      factory,
      evidence: {
        id: 'brg-vl1',
        l2Deployment: binding.l2Deployment,
        ...bridgeL2Evidence('brg-vl1', document, binding, bound?.depositAuth.address),
      },
      binding,
      txAmountCap: document.deployment.txAmountCap,
      unit: bridgeModule,
      portalDeployment: proof('b'),
      seed: bridgeSeed,
      l2Artifact: receipt.l2Artifact,
      proofOf: () => proof('8'),
    });
    // publish_root_records.
    const factoryResult = publishFactory(factory, sourceCommit);
    assert.equal(factoryResult.status, 0, factoryResult.stderr);
    const bridgeResult = publish(bridge, sourceCommit);
    assert.equal(bridgeResult.status, 0, bridgeResult.stderr);
    return [JSON.parse(factoryResult.stdout), JSON.parse(bridgeResult.stdout)];
  };
  const refs = run('a'.repeat(40));
  assert.deepEqual(stored(refs[0].path).verification, verification);
  const record = stored(refs[1].path);
  assert.deepEqual([record.depositAuth, record.depositLimits], [limitedBridge.depositAuth, limitedBridge.depositLimits]);
  const count = objects().length;
  assert.deepEqual(run('d'.repeat(40)), refs);
  assert.equal(objects().length, count, 'a second run publishes nothing');
});

test('the root refuses a deposit limit at a Portal that names no DepositAuth', () => {
  const document = withBridgeFactory(parseSeedFile(limitedSeed), 'bfc-vf1');
  const optedOut = { ...document, deployment: { ...document.deployment, depositAuth: 'none' as const } };
  // The L2 step sets no limit at a Portal that names no DepositAuth, so its binding has none.
  assert.throws(
    () => bridgeL2Evidence('brg-vl1', optedOut, {}, verifiedFactory.record.verification.depositAuth.address),
    /the deposit limits of brg-vl1 on the L2 differ from its seed; a Portal that names no DepositAuth has no limit/,
  );
});

test('a bridge factory revision adds policies and tiers to its L2 contracts, and keeps the recorded ones', t => {
  const { catalog, stored, publishFactory, receipt, hostRef } = fixture(t);
  const seed = catalog.addBytes(
    'deployments/seeds/bridge-factories/bfc-vf1',
    bridgeFactorySeedBytes(parseBridgeFactorySeedDocument(verifiedFactorySeed)),
  );
  const publishWith = (verification: unknown, commit: string) =>
    publishFactory(verifiedFactoryFacts(receipt, hostRef, seed, verification, commit), commit);
  const recorded = verifiedFactory.record.verification;
  const [provider] = recorded.providers;
  const policy = { ...provider!.policies[0]!, salt: '2' };
  const grown = {
    ...recorded,
    providers: [{ ...provider, policies: [...provider!.policies, policy], policyIds: ['11', '12'] }],
    tiers: [...recorded.tiers, { provider: 0, policy: 1 }],
  };
  const first = publishWith(recorded, 'a'.repeat(40));
  assert.equal(first.status, 0, first.stderr);
  const second = publishWith(grown, 'd'.repeat(40));
  assert.equal(second.status, 0, second.stderr);
  const [before, after] = [first, second].map(result => stored(JSON.parse(result.stdout).path));
  assert.deepEqual(after!.previous, JSON.parse(first.stdout));
  assert.equal(after!.anchorSha256, before!.anchorSha256);
  assert.deepEqual(after!.verification, grown);
  // A revision that changes a recorded policy cannot publish.
  const changed = publishWith({ ...grown, providers: [{ ...grown.providers[0], policies: [policy, provider!.policies[0]!] }] }, 'd'.repeat(40));
  assert.notEqual(changed.status, 0);
  assert.match(changed.stderr, /the policies of provider 0 do not start with the recorded policies; policies only grow/);
});

test('a record without an optional fixed field has the anchor of its other fixed values', () => {
  const ref = { path: `oxide-poc/dev/x/${'a'.repeat(64)}.json`, sha256: 'a'.repeat(64) };
  for (const [fixed, field] of [
    [bridgeUnit.fixed(bridgeCandidate('brg-v1', ref) as never), 'depositAuth'],
    [bridgeFactoryUnit.fixed(bridgeFactoryCandidate('bfc-v1', ref, ref) as never), 'verification'],
  ] as const) {
    const { [field]: _absent, ...others } = fixed as Record<string, unknown>;
    assert.equal(canonicalSha256(fixed), canonicalSha256(others), field);
  }
});
