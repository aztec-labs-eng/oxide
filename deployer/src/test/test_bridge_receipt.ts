import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { bridgeUnit } from '../bridge/bridge_receipt.js';
import { deriveClaimFpcAddress } from '../bridge/derive_claim_fpc_address.js';
import { type BridgeClaimFpc, deploymentSeedBytes, readSeedDocument } from '../bridge/parse_bridge_seed.js';
import { root } from '../lib/commands.js';
import { addBridgeFactory, createdWithdrawalSubsidy, dependsOn, fakeAws, hostRelease, l2 } from './fixtures.js';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const chain = JSON.parse(readFileSync(path.join(root, 'environments/profiles/dev.json'), 'utf8')).chain;
const bucket = 'oxide-releases-dev-test';
const bridgePrefix = 'oxide-poc/dev/deployments/bridge/brg-v1/';
const seedDirectory = path.join(root, 'environments/deployments/seeds/dev/bridges');
// The test seeds live in a temporary copy of the seeds tree, so a failed run leaves nothing in the source tree.
const fixtureSeeds = mkdtempSync(path.join(os.tmpdir(), 'oxide-bridge-receipt-seeds-'));
cpSync(path.join(root, 'environments/deployments/seeds'), fixtureSeeds, { recursive: true });
copyFileSync(path.join(seedDirectory, 'example.json'), path.join(fixtureSeeds, 'dev/bridges/brg-v1.json'));
after(() => rmSync(fixtureSeeds, { recursive: true, force: true }));
const fixtureSeed = path.join(fixtureSeeds, 'dev/bridges/brg-v1.json');
const exampleSeed = JSON.parse(readFileSync(fixtureSeed, 'utf8'));
// The ClaimFPC that a bridge run records for a seed.
const recordedClaimFpc = async (claimFpc: BridgeClaimFpc) => ({
  ...claimFpc,
  beneficiary: await deriveClaimFpcAddress(claimFpc),
});
const exampleClaimFpc = await recordedClaimFpc(exampleSeed.claimFpc);
// Names another ClaimFPC in the checked-in seed until the test ends.
async function moveClaimFpc(t: { after(fn: () => void): void }, salt: string) {
  const claimFpc = { ...exampleSeed.claimFpc, salt };
  writeFileSync(fixtureSeed, JSON.stringify({ ...exampleSeed, claimFpc }));
  t.after(() => writeFileSync(fixtureSeed, JSON.stringify(exampleSeed)));
  return recordedClaimFpc(claimFpc);
}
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
// The withdrawal subsidy has no transaction of its own: its executor's creation transaction created it.
const subsidyProof = (executorDigit: string) => ({ ...proof(executorDigit), codeHash: `0x${'d'.repeat(64)}` });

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
    spawnSync(process.execPath, [cli, command, ...args], {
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
    });
  const candidate = path.join(output, 'bridge.json');
  const publish = (value: unknown, commit: string, dirty = false) => {
    writeFileSync(candidate, JSON.stringify(value));
    return invoke('publish_bridge_receipt', [candidate, bucket], commit, dirty);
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
    withdrawalSubsidy: createdWithdrawalSubsidy(`0x${'e'.repeat(40)}`),
    withdrawalPriceFeed: `0x${'d'.repeat(40)}`,
    plainWithdrawalExecutor: `0x${'e'.repeat(40)}`,
    firstProverProofSubmitter: `0x${'8'.repeat(40)}`,
    fpcFunder: `0x${'f'.repeat(40)}`,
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
      plainWithdrawalExecutor: proof('e'),
      firstProverProofSubmitter: proof('8'),
      proverSubsidy: proof('4'),
      withdrawalSubsidy: subsidyProof('e'),
      fpcFunder: proof('f'),
    },
    l2Artifact: {
      path: `oxide-poc/dev/artifacts/contracts/l2-token/${'e'.repeat(64)}/OxideToken.json`,
      sha256: 'e'.repeat(64),
      classId: `0x${'a'.repeat(64)}`,
    },
    claimFpc: exampleClaimFpc,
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
  assert.deepEqual(published.retiredExecutors, []);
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
    'plainWithdrawalExecutor',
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

test('a periphery change publishes a revision that keeps the fixed facts and retires the old executor', t => {
  const { output, stored, invoke, publish, receipt, rerun, factory } = fixture(t);
  factory();
  const none = invoke('bridge_current', [bucket, 'brg-v1', output], receipt.sourceCommit);
  assert.equal(none.status, 0, none.stderr);
  assert.equal(existsSync(path.join(output, 'current-bridge-ref.json')), false);

  const ownerCalls = { setFlowPricing0: { address: receipt.withdrawalSubsidy, transactions: [`0x${'1'.repeat(64)}`] } };
  const first = JSON.parse(publish({ ...receipt, ownerCalls }, receipt.sourceCommit).stdout);
  const executor = `0x${'5'.repeat(40)}`;
  const revised = {
    ...rerun,
    ownerCalls: {
      setFlowPricing0: { address: createdWithdrawalSubsidy(executor), transactions: [`0x${'2'.repeat(64)}`] },
    },
    plainWithdrawalExecutor: executor,
    withdrawalSubsidy: createdWithdrawalSubsidy(executor),
    peripheryDeployment: {
      ...rerun.peripheryDeployment,
      plainWithdrawalExecutor: proof('5'),
      withdrawalSubsidy: subsidyProof('5'),
    },
  };
  const second = publish(revised, rerun.sourceCommit);
  assert.equal(second.status, 0, second.stderr);
  const ref = JSON.parse(second.stdout);
  assert.notDeepEqual(ref, first);
  assert.deepEqual(stored(`${bridgePrefix}current.json`), ref);
  const revision = stored(ref.path);
  const original = stored(first.path);
  assert.equal(revision.plainWithdrawalExecutor, executor);
  assert.deepEqual(revision.ownerCalls, revised.ownerCalls);
  assert.equal(revision.sourceCommit, rerun.sourceCommit);
  assert.deepEqual(revision.previous, first);
  assert.deepEqual(revision.retiredExecutors, [
    {
      plainWithdrawalExecutor: receipt.plainWithdrawalExecutor,
      withdrawalSubsidy: receipt.withdrawalSubsidy,
      revision: first,
    },
  ]);
  assert.equal(revision.anchorSha256, original.anchorSha256);
  assert.deepEqual(revision.l2Deployment, original.l2Deployment, 'the first run stays the token evidence');
  assert.deepEqual(revision.requires, original.requires);

  const repriced = {
    ...revised,
    ownerCalls: { setFlowPricing0: { ...revised.ownerCalls.setFlowPricing0, transactions: [`0x${'3'.repeat(64)}`] } },
  };
  const configured = publish(repriced, rerun.sourceCommit);
  assert.equal(configured.status, 0, configured.stderr);
  const configuredRef = JSON.parse(configured.stdout);
  assert.notDeepEqual(configuredRef, ref);
  assert.deepEqual(stored(configuredRef.path).ownerCalls, repriced.ownerCalls);
  const repeated = publish(repriced, rerun.sourceCommit);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.deepEqual(JSON.parse(repeated.stdout), configuredRef);

  // The Portal does not bind the FPC funder, so a new funder is a periphery revision.
  const funder = `0x${'7'.repeat(40)}`;
  const refunded = publish(
    {
      ...revised,
      fpcFunder: funder,
      peripheryDeployment: { ...revised.peripheryDeployment, fpcFunder: proof('7') },
    },
    rerun.sourceCommit,
  );
  assert.equal(refunded.status, 0, refunded.stderr);
  const funded = stored(JSON.parse(refunded.stdout).path);
  assert.equal(funded.fpcFunder, funder);
  assert.equal(funded.anchorSha256, original.anchorSha256);
  const restored = publish(revised, rerun.sourceCommit);
  assert.equal(restored.status, 0, restored.stderr);

  const latest = JSON.parse(restored.stdout);
  const repeat = publish(revised, rerun.sourceCommit);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.deepEqual(JSON.parse(repeat.stdout), latest);
  const current = invoke('bridge_current', [bucket, 'brg-v1', output], rerun.sourceCommit);
  assert.equal(current.status, 0, current.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path.join(output, 'current-bridge-ref.json'), 'utf8')), latest);
  assert.deepEqual(
    JSON.parse(readFileSync(path.join(output, 'current-bridge.json'), 'utf8')).plainWithdrawalExecutor,
    revision.plainWithdrawalExecutor,
  );

  // Returning to the retired executor takes it off the retired list.
  const reverted = publish(rerun, rerun.sourceCommit);
  assert.equal(reverted.status, 0, reverted.stderr);
  assert.deepEqual(stored(JSON.parse(reverted.stdout).path).retiredExecutors, [
    { plainWithdrawalExecutor: executor, withdrawalSubsidy: revised.withdrawalSubsidy, revision: latest },
  ]);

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

test('a revision without the stablecoin withdrawal executor reads it as null, and a periphery revision adds it', t => {
  const { stored, publish, receipt, rerun, factory } = fixture(t);
  factory();
  const first = JSON.parse(publish(receipt, receipt.sourceCommit).stdout);
  const original = stored(first.path);
  assert.equal(original.stablecoinWithdrawalExecutor, null);
  assert.equal(original.stablecoinWithdrawalSubsidy, null);

  const executor = `0x${'9'.repeat(40)}`;
  const subsidy = `0x${'8'.repeat(40)}`;
  const withStablecoin = {
    ...rerun,
    stablecoinWithdrawalExecutor: executor,
    stablecoinWithdrawalSubsidy: subsidy,
    peripheryDeployment: {
      ...rerun.peripheryDeployment,
      stablecoinWithdrawalExecutor: proof('9'),
      stablecoinWithdrawalSubsidy: proof('8'),
    },
  };
  const second = publish(withStablecoin, rerun.sourceCommit);
  assert.equal(second.status, 0, second.stderr);
  const revision = stored(JSON.parse(second.stdout).path);
  assert.deepEqual(revision.previous, first);
  assert.equal(revision.anchorSha256, original.anchorSha256);
  assert.equal(revision.plainWithdrawalExecutor, receipt.plainWithdrawalExecutor);
  assert.equal(revision.stablecoinWithdrawalExecutor, executor);
  assert.equal(revision.stablecoinWithdrawalSubsidy, subsidy);
  assert.deepEqual(revision.retiredExecutors, [], 'the plain withdrawal executor stays the default');

  const { stablecoinWithdrawalSubsidy: _subsidy, ...unpaired } = withStablecoin;
  const refused = publish(unpaired, rerun.sourceCommit);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /stablecoin withdrawal executor fields and deployment proofs must be paired/);
});

test('a bridge plan for a deployed bridge may redeploy only periphery contracts', t => {
  const { output, invoke } = fixture(t);
  const portal = `0x${'2'.repeat(40)}`;
  const fixed = [
    'external:registry',
    'external:underlying',
    'external:teeRegistry',
    'external:portalFactory',
    'external:oxidePortal',
  ];
  const resource = (id: string, action = 'reuse') => ({
    id,
    action,
    address: id === 'external:oxidePortal' ? portal : `0x${'1'.repeat(40)}`,
  });
  const check = (resources: unknown[], current = portal) => {
    const file = path.join(output, 'plan.json');
    writeFileSync(file, JSON.stringify({ resources }));
    return invoke('check_bridge_plan', [file, current], 'a'.repeat(40));
  };
  const reuse = fixed.map(id => resource(id));
  const kept = check([...reuse, resource('contract:plainWithdrawalExecutor'), resource('contract:proverSubsidy')]);
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(kept.stdout, /deploying nothing/);
  const periphery = check([
    ...reuse,
    resource('contract:fpcFunder', 'deploy'),
    resource('contract:plainWithdrawalExecutor', 'deploy'),
    resource('external:withdrawalPriceFeed'),
  ]);
  assert.equal(periphery.status, 0, periphery.stderr);
  assert.match(periphery.stdout, /deploying contract:fpcFunder, contract:plainWithdrawalExecutor$/m);
  // The stablecoin withdrawal subsidy is a contract of the project.
  const stablecoin = check([
    ...reuse,
    resource('contract:stablecoinWithdrawalExecutor', 'deploy'),
    resource('contract:stablecoinWithdrawalSubsidy', 'deploy'),
  ]);
  assert.equal(stablecoin.status, 0, stablecoin.stderr);
  assert.match(
    stablecoin.stdout,
    /deploying contract:stablecoinWithdrawalExecutor, contract:stablecoinWithdrawalSubsidy$/m,
  );
  // The plain withdrawal executor creates its withdrawal subsidy, so the project has no resource for it.
  const subsidy = check([...reuse, resource('contract:withdrawalSubsidy', 'deploy')]);
  assert.notEqual(subsidy.status, 0);
  assert.match(subsidy.stderr, /unknown bridge resource contract:withdrawalSubsidy/);

  const conflict = check(fixed.map(id => resource(id, id === 'external:oxidePortal' ? 'conflict' : 'reuse')));
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /external:oxidePortal would conflict; .*new bridge ID/);
  const peripheryConflict = check([...reuse, resource('contract:proverSubsidy', 'conflict')]);
  assert.notEqual(peripheryConflict.status, 0);
  assert.match(peripheryConflict.stderr, /contract:proverSubsidy would conflict/);
  // The Portal and the bridge factory's contracts are not this project's to deploy.
  for (const id of ['contract:oxidePortal', 'contract:certManager', 'contract:frozenNotesVerifier']) {
    const unknown = check([...reuse, resource(id, 'deploy')]);
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stderr, new RegExp(`unknown bridge resource ${id}`));
  }
  const missing = check(reuse.filter(item => item.id !== 'external:portalFactory'));
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /bridge plan has no external:portalFactory/);
  const otherPortal = check(reuse, `0x${'9'.repeat(40)}`);
  assert.notEqual(otherPortal.status, 0);
  assert.match(otherPortal.stderr, /another Portal/);
});

test('a new ClaimFPC is a periphery revision with a new FPC funder', async t => {
  const { stored, publish, receipt, rerun, factory } = fixture(t);
  factory();
  const first = JSON.parse(publish(receipt, receipt.sourceCommit).stdout);
  const original = stored(first.path);
  assert.equal(original.legacyClaimFpc, null);

  const claimFpc = await moveClaimFpc(t, `0x${'1'.repeat(64)}`);
  const stale = publish(rerun, rerun.sourceCommit);
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /bridge receipt ClaimFPC differs from the checked-in seed/);
  const forged = publish(
    { ...rerun, claimFpc: { ...claimFpc, beneficiary: `0x${'7'.repeat(64)}` } },
    rerun.sourceCommit,
  );
  assert.notEqual(forged.status, 0);
  assert.match(forged.stderr, /bridge receipt ClaimFPC differs from the checked-in seed/);

  const funder = `0x${'7'.repeat(40)}`;
  const moved = publish(
    {
      ...rerun,
      claimFpc,
      fpcFunder: funder,
      peripheryDeployment: { ...rerun.peripheryDeployment, fpcFunder: proof('7') },
    },
    rerun.sourceCommit,
  );
  assert.equal(moved.status, 0, moved.stderr);
  const ref = JSON.parse(moved.stdout);
  const revision = stored(ref.path);
  assert.deepEqual(revision.previous, first);
  assert.deepEqual(revision.claimFpc, claimFpc);
  assert.equal(revision.fpcFunder, funder);
  assert.equal(revision.legacyClaimFpc, null);
  assert.equal(revision.anchorSha256, original.anchorSha256);
});

test('a bridge published while the ClaimFPC was fixed keeps its first ClaimFPC in its anchor', async t => {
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
    ...body,
    claimFpc: legacyClaimFpc,
    stage: 'verified',
    requires: { bridgeFactory: dependsOn(catalog, 'identity', factoryRef) },
    retiredExecutors: [],
  });
  const original = stored(first.path);
  assert.equal('legacyClaimFpc' in original, false);
  assert.deepEqual((bridgeUnit.fixed(original as never) as { claimFpc: unknown }).claimFpc, legacyClaimFpc);

  const result = publish(rerun, rerun.sourceCommit);
  assert.equal(result.status, 0, result.stderr);
  const revision = stored(JSON.parse(result.stdout).path);
  assert.deepEqual(revision.previous, first);
  assert.deepEqual(revision.claimFpc, exampleClaimFpc);
  assert.deepEqual(revision.legacyClaimFpc, legacyClaimFpc);
  assert.equal(revision.anchorSha256, original.anchorSha256);

  const claimFpc = await moveClaimFpc(t, `0x${'1'.repeat(64)}`);
  const again = publish({ ...rerun, claimFpc }, rerun.sourceCommit);
  assert.equal(again.status, 0, again.stderr);
  const latest = stored(JSON.parse(again.stdout).path);
  assert.deepEqual(latest.claimFpc, claimFpc);
  assert.deepEqual(latest.legacyClaimFpc, legacyClaimFpc);
  assert.equal(latest.anchorSha256, original.anchorSha256);
});
