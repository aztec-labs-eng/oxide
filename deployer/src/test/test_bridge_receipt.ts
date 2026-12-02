import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { bridgeUnit } from '../bridge/bridge_receipt.js';
import { deploymentSeedBytes, parseSeedDocument, readSeedDocument } from '../bridge/parse_bridge_seed.js';
import { root } from '../lib/commands.js';
import { addBridgeFactory, dependsOn, fakeAws, gadgetBridgeFields, hostRelease, l2 } from './fixtures.js';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const publishScript = `
import { readFileSync } from 'node:fs';
import { publishBridgeFacts } from ${JSON.stringify(new URL('../bridge/bridge_receipt.js', import.meta.url).href)};
console.log(JSON.stringify(await publishBridgeFacts(JSON.parse(readFileSync(process.argv[1], 'utf8')), process.argv[2])));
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
// A verified bridge on the example's underlying token and L2, with the verification of the staging seed.
const example = JSON.parse(readFileSync(path.join(seedDirectory, 'example.json'), 'utf8'));
const { rate: _rate, globalLimit: _limit, ...exampleCommon } = example.deployment;
const verifiedSeed = {
  deployment: {
    ...Object.fromEntries(
      ['underlyingAddress', 'underlyingCodeHash', 'rollupVersion', 'txAmountCap'].map(field => [
        field,
        exampleCommon[field],
      ]),
    ),
    verification: JSON.parse(
      readFileSync(path.join(root, 'environments/deployments/seeds/v6-staging/bridges/brg-vtst-v6b.json'), 'utf8'),
    ).deployment.verification,
  },
  policies: { pricing: { subsidyPerProverClaim: '0' } },
  token: example.token,
};
writeFileSync(path.join(fixtureSeeds, 'dev/bridges/brg-vv1.json'), JSON.stringify(verifiedSeed));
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
  const factory = () => addBridgeFactory(catalog, 'bfc-v1', hostRef);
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
    proverSubsidy: `0x${'4'.repeat(40)}`,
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
    ownerCalls: { setProverSubsidy: { address: `0x${'4'.repeat(40)}`, transactions: [`0x${'1'.repeat(64)}`] } },
    peripheryDeployment: {
      firstProverProofSubmitter: proof('8'),
      proverSubsidy: proof('4'),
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
  return { catalog, output, objects, stored, invoke, publish, receipt, rerun, factory };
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

  for (const field of [
    'proverSubsidy',
    'firstProverProofSubmitter',
    'teeRegistry',
    'txAmountCap',
    'peripheryDeployment',
  ] as const) {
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
  const subsidy = `0x${'5'.repeat(40)}`;
  const revised = {
    ...rerun,
    proverSubsidy: subsidy,
    ownerCalls: { setProverSubsidy: { address: subsidy, transactions: [`0x${'2'.repeat(64)}`] } },
    peripheryDeployment: { ...rerun.peripheryDeployment, proverSubsidy: proof('5') },
  };
  const second = publish(revised, rerun.sourceCommit);
  assert.equal(second.status, 0, second.stderr);
  const ref = JSON.parse(second.stdout);
  assert.notDeepEqual(ref, first);
  assert.deepEqual(stored(`${bridgePrefix}current.json`), ref);
  const revision = stored(ref.path);
  const original = stored(first.path);
  assert.equal(revision.proverSubsidy, subsidy);
  assert.deepEqual(revision.ownerCalls, revised.ownerCalls);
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

  // The slim root keeps the ProverSubsidy, the FirstProverProofSubmitter and the setProverSubsidy call, so the
  // current revision stays.
  const kept = publish(rerun, rerun.sourceCommit);
  assert.equal(kept.status, 0, kept.stderr);
  assert.deepEqual(JSON.parse(kept.stdout), first);
  assert.deepEqual(stored(`${bridgePrefix}current.json`), first);

  // A change of a kept contract publishes a revision without the gadgets, with the anchor of the bridge.
  const subsidy = `0x${'5'.repeat(40)}`;
  const changed = publish(
    {
      ...rerun,
      proverSubsidy: subsidy,
      peripheryDeployment: { ...rerun.peripheryDeployment, proverSubsidy: proof('5') },
    },
    rerun.sourceCommit,
  );
  assert.equal(changed.status, 0, changed.stderr);
  const revision = stored(JSON.parse(changed.stdout).path);
  assert.deepEqual(revision.previous, first);
  assert.equal(revision.anchorSha256, original.anchorSha256);
  assert.equal(revision.proverSubsidy, subsidy);
  for (const field of [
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
  assert.deepEqual(Object.keys(revision.peripheryDeployment as object).sort(), [
    'firstProverProofSubmitter',
    'proverSubsidy',
  ]);
  assert.deepEqual(Object.keys(revision.ownerCalls as object), ['setProverSubsidy']);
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

  const subsidy = `0x${'5'.repeat(40)}`;
  const result = publish(
    {
      ...rerun,
      proverSubsidy: subsidy,
      peripheryDeployment: { ...rerun.peripheryDeployment, proverSubsidy: proof('5') },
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

test('a verified bridge records its L2 contracts and the factory of its Portal, and they stay fixed', t => {
  const { catalog, stored, publish, rerun, factory } = fixture(t);
  factory();
  const seed = catalog.addBytes(
    'deployments/seeds/bridges/brg-vv1',
    deploymentSeedBytes(
      parseSeedDocument({ ...verifiedSeed, deployment: { ...verifiedSeed.deployment, bridgeFactory: 'bfc-v1' } }),
    ),
  );
  const contract = (digit: string) => ({
    address: `0x${digit.repeat(64)}`,
    classId: `0x${digit.repeat(63)}1`,
    salt: `0x${digit.repeat(63)}2`,
    initializationHash: `0x${digit.repeat(63)}3`,
  });
  const verification = {
    owner: `0x${'1'.repeat(64)}`,
    credentials: contract('c'),
    depositAuth: contract('d'),
    policyId: 0,
    tier: 0,
    depositLimit: verifiedSeed.deployment.verification.depositLimit,
    portalFactoryDeployment: proof('9'),
  };
  // The VerifiedPortalFactory of the bridge, not the PortalFactory of its bridge factory, deployed the Portal.
  const verified = { ...rerun, bridgeId: 'brg-vv1', seed, portalFactory: `0x${'9'.repeat(40)}`, verification };
  const otherLimit = publish({ ...verified, verification: { ...verification, depositLimit: '1' } }, rerun.sourceCommit);
  assert.match(otherLimit.stderr, /L2 verification differs from its seed/);
  const first = publish(verified, rerun.sourceCommit);
  assert.equal(first.status, 0, first.stderr);
  const original = stored(JSON.parse(first.stdout).path);
  assert.deepEqual(original.verification, verification);
  assert.equal(original.portalFactory, verified.portalFactory);

  const revised = {
    ...verified,
    proverSubsidy: `0x${'5'.repeat(40)}`,
    peripheryDeployment: { ...verified.peripheryDeployment, proverSubsidy: proof('5') },
  };
  const second = publish(revised, rerun.sourceCommit);
  assert.equal(second.status, 0, second.stderr);
  const revision = stored(JSON.parse(second.stdout).path);
  assert.deepEqual(revision.verification, verification);
  assert.equal(revision.anchorSha256, original.anchorSha256);
  const moved = publish(
    { ...revised, verification: { ...verification, depositAuth: contract('e') } },
    rerun.sourceCommit,
  );
  assert.match(moved.stderr, /verification is fixed for brg-vv1/);
});
