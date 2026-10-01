import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { root } from '../lib/commands.js';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const chain = JSON.parse(readFileSync(path.join(root, 'infra/root/env.json'), 'utf8')).environments.dev.chain;
const bucket = 'oxidepoc-releases-dev-test';
const bridgePrefix = 'oxide-poc/dev/deployments/bridge/brg-dev-cust-008/';
const fakeGit = `#!/usr/bin/env node
const command = process.argv[2];
if (command === 'rev-parse') console.log(process.env.FAKE_COMMIT);
else if (command === 'status' && process.env.FAKE_DIRTY === '1') console.log(' M source.ts');
else if (command !== 'status' && command !== 'check-ignore') process.exit(2);
`;
// An S3 bucket held in one JSON file of base64 objects, with ETag preconditions for the current pointer.
const fakeAws = `#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const flag = name => args[args.indexOf(name) + 1];
const objects = JSON.parse(readFileSync(process.env.FAKE_S3_MAP, 'utf8'));
const key = flag('--key');
const bytes = objects[key] && Buffer.from(objects[key], 'base64');
const etag = value => '"' + createHash('sha256').update(value).digest('hex').slice(0, 12) + '"';
if (args[0] !== 's3api' || flag('--region') !== 'eu-west-2') process.exit(2);
if (args[1] === 'get-object') {
  if (!bytes) { console.error('NoSuchKey'); process.exit(1); }
  const afterKey = args[args.indexOf('--key') + 2];
  writeFileSync(afterKey.startsWith('--') ? args.at(-1) : afterKey, bytes);
  console.log(JSON.stringify({ ETag: etag(bytes) }));
} else if (args[1] === 'head-object') {
  if (!bytes) process.exit(1);
  console.log(JSON.stringify({ ChecksumSHA256: createHash('sha256').update(bytes).digest('base64') }));
} else if (args[1] === 'put-object') {
  if (args.includes('--if-none-match') && bytes) { console.error('PreconditionFailed'); process.exit(1); }
  if (args.includes('--if-match') && (!bytes || flag('--if-match') !== etag(bytes))) {
    console.error('PreconditionFailed'); process.exit(1);
  }
  objects[key] = readFileSync(flag('--body')).toString('base64');
  writeFileSync(process.env.FAKE_S3_MAP, JSON.stringify(objects));
  console.log('{}');
} else process.exit(2);
`;

const proof = (digit: string) => ({ blockNumber: '11796733', transactionHash: `0x${digit.repeat(64)}`,
  blockHash: `0x${'c'.repeat(64)}`, codeHash: `0x${digit.repeat(64)}` });

function fixture(t: { after(fn: () => void): void }) {
  mkdirSync(path.join(root, 'dist'), { recursive: true });
  const output = mkdtempSync(path.join(root, 'dist/core-receipt-test-'));
  const fake = mkdtempSync(path.join(os.tmpdir(), 'oxide-core-s3-test-'));
  t.after(() => { rmSync(output, { recursive: true, force: true }); rmSync(fake, { recursive: true, force: true }); });
  const bin = path.join(fake, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'git'), fakeGit, { mode: 0o755 });
  writeFileSync(path.join(bin, 'aws'), fakeAws, { mode: 0o755 });
  const mapFile = path.join(fake, 'objects.json');
  const seedBytes = readFileSync(path.join(root, 'deployments/seeds/brg-dev-cust-008.json'));
  const seedSha = createHash('sha256').update(seedBytes).digest('hex');
  const seedRef = { path: `oxide-poc/dev/deployments/seeds/brg-dev-cust-008/${seedSha}.json`, sha256: seedSha };
  writeFileSync(mapFile, JSON.stringify({ [seedRef.path]: seedBytes.toString('base64') }));
  const objects = (): Record<string, string> => JSON.parse(readFileSync(mapFile, 'utf8'));
  const stored = (key: string): Record<string, unknown> =>
    JSON.parse(Buffer.from(objects()[key]!, 'base64').toString('utf8'));
  const invoke = (command: string, args: string[], commit: string, dirty = false) =>
    spawnSync(process.execPath, [cli, command, ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
        FAKE_COMMIT: commit, FAKE_DIRTY: dirty ? '1' : '0', FAKE_S3_MAP: mapFile,
        TARGET_ENVIRONMENT: 'dev', AWS_REGION: 'eu-west-2' },
    });
  const candidate = path.join(output, 'core.json');
  const publish = (value: unknown, commit: string, dirty = false) => {
    writeFileSync(candidate, JSON.stringify(value));
    return invoke('publish_core_receipt', [candidate, bucket], commit, dirty);
  };
  const receipt = {
    stage: 'core', environment: 'dev', bridgeId: 'brg-dev-cust-008',
    workspace: 'dev__brg-dev-cust-008', sourceCommit: 'a'.repeat(40),
    seed: seedRef, l1ChainId: chain.chainId, l1GenesisHash: chain.genesisHash,
    rollupVersion: chain.rollupVersion, rollup: chain.rollup, portal: `0x${'2'.repeat(40)}`,
    token: `0x${'3'.repeat(64)}`, proverSubsidy: `0x${'4'.repeat(40)}`,
    withdrawalSubsidy: null, withdrawalPriceFeed: null,
    plainWithdrawalExecutor: `0x${'e'.repeat(40)}`, fpcFunder: `0x${'f'.repeat(40)}`,
    certManager: `0x${'a'.repeat(40)}`, nitroValidator: `0x${'b'.repeat(40)}`,
    frozenNotesRefundVerifier: `0x${'c'.repeat(40)}`, frozenDepositRefundVerifier: `0x${'d'.repeat(40)}`,
    unprocessedDepositRefundVerifier: `0x${'1'.repeat(40)}`, frozenNotesRefundVkSha256: 'c'.repeat(64),
    frozenDepositRefundVkSha256: 'd'.repeat(64), unprocessedDepositRefundVkSha256: '1'.repeat(64),
    l2Deployment: { action: 'deployed', address: `0x${'3'.repeat(64)}`,
      portal: `0x${'2'.repeat(40)}`, txHash: `0x${'5'.repeat(64)}`,
      classId: `0x${'a'.repeat(64)}`, verifiedAt: 'checkpointed' },
    initialization: { action: 'initialized', txHash: `0x${'6'.repeat(64)}` },
    portalDeployment: proof('b'),
    peripheryDeployment: { plainWithdrawalExecutor: proof('e'), proverSubsidy: proof('4'), withdrawalSubsidy: null },
    l2Artifact: { path: `oxide-poc/dev/artifacts/contracts/l2-token/${'e'.repeat(64)}/OxideToken.json`,
      sha256: 'e'.repeat(64), classId: `0x${'a'.repeat(64)}` },
    claimFpc: { beneficiary: `0x${'7'.repeat(64)}`,
      classId: `0x${'8'.repeat(64)}`, salt: `0x${'9'.repeat(64)}` },
  };
  const rerun = { ...receipt, sourceCommit: 'd'.repeat(40),
    l2Deployment: { ...receipt.l2Deployment, action: 'reused', txHash: undefined },
    initialization: { action: 'reused', txHash: null } };
  return { output, objects, stored, invoke, publish, receipt, rerun };
}

test('a bridge publishes its first core revision once and reruns reuse it', t => {
  const { output, objects, stored, invoke, publish, receipt, rerun } = fixture(t);
  const first = publish(receipt, receipt.sourceCommit);
  assert.equal(first.status, 0, first.stderr);
  const ref = JSON.parse(first.stdout);
  assert.match(ref.path, new RegExp(`^${bridgePrefix}[a-f0-9]{64}\\.json$`));
  assert.deepEqual(stored(`${bridgePrefix}current.json`), ref);
  const published = stored(ref.path);
  assert.equal(published.previous, null);
  assert.deepEqual(published.retiredExecutors, []);
  assert.match(String(published.anchorSha256), /^[a-f0-9]{64}$/);

  const count = Object.keys(objects()).length;
  const again = publish(rerun, rerun.sourceCommit);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout), ref);
  assert.equal(Object.keys(objects()).length, count, 'a rerun publishes nothing');

  // A rebuilt token artifact with the same class keeps the first artifact pinned.
  const rebuilt = { ...rerun, l2Artifact: { ...rerun.l2Artifact,
    path: `oxide-poc/dev/artifacts/contracts/l2-token/${'f'.repeat(64)}/OxideToken.json`, sha256: 'f'.repeat(64) } };
  const sameClass = publish(rebuilt, rerun.sourceCommit);
  assert.equal(sameClass.status, 0, sameClass.stderr);
  assert.deepEqual(JSON.parse(sameClass.stdout), ref);

  for (const field of ['plainWithdrawalExecutor', 'certManager', 'peripheryDeployment'] as const) {
    const { [field]: _omitted, ...missing } = rerun;
    const result = publish(missing, rerun.sourceCommit);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(field));
  }
  // The receipt must record its environment's chain.
  for (const field of [['rollup', `0x${'9'.repeat(40)}`], ['rollupVersion', '1'], ['l1ChainId', 1]] as const) {
    const elsewhere = publish({ ...rerun, [field[0]]: field[1] }, rerun.sourceCommit);
    assert.notEqual(elsewhere.status, 0);
    assert.match(elsewhere.stderr, /core receipt chain differs from the environment chain/);
  }
  const missingSeed = publish({ ...rerun, seed: { path: rerun.seed.path.replace(rerun.seed.sha256, '0'.repeat(64)),
    sha256: '0'.repeat(64) } }, rerun.sourceCommit);
  assert.notEqual(missingSeed.status, 0);
  assert.match(missingSeed.stderr, /NoSuchKey|get-object/);
  const dirty = publish(rerun, rerun.sourceCommit, true);
  assert.notEqual(dirty.status, 0);
  assert.match(dirty.stderr, /clean, committed source tree/);

  const refFile = path.join(output, 'core-ref.json');
  writeFileSync(refFile, first.stdout);
  const fetched = path.join(output, 'fetched.json');
  const download = invoke('fetch_core_receipt', [refFile, fetched, bucket], rerun.sourceCommit);
  assert.equal(download.status, 0, download.stderr);
  assert.deepEqual(JSON.parse(readFileSync(fetched, 'utf8')), published);
  const badRef = path.join(output, 'bad-ref.json');
  writeFileSync(badRef, JSON.stringify({ ...ref, sha256: '0'.repeat(64) }));
  const tampered = invoke('fetch_core_receipt', [badRef, path.join(output, 'bad.json'), bucket], rerun.sourceCommit);
  assert.notEqual(tampered.status, 0);
  assert.match(tampered.stderr, /content addressed|SHA256/);
});

test('a periphery change publishes a revision that keeps the fixed facts and retires the old executor', t => {
  const { output, stored, invoke, publish, receipt, rerun } = fixture(t);
  const none = invoke('core_current', [bucket, 'brg-dev-cust-008', output], receipt.sourceCommit);
  assert.equal(none.status, 0, none.stderr);
  assert.equal(existsSync(path.join(output, 'current-core-ref.json')), false);

  const first = JSON.parse(publish(receipt, receipt.sourceCommit).stdout);
  const executor = `0x${'5'.repeat(40)}`;
  const revised = { ...rerun, plainWithdrawalExecutor: executor,
    peripheryDeployment: { ...rerun.peripheryDeployment, plainWithdrawalExecutor: proof('5') } };
  const second = publish(revised, rerun.sourceCommit);
  assert.equal(second.status, 0, second.stderr);
  const ref = JSON.parse(second.stdout);
  assert.notDeepEqual(ref, first);
  assert.deepEqual(stored(`${bridgePrefix}current.json`), ref);
  const revision = stored(ref.path);
  const original = stored(first.path);
  assert.equal(revision.plainWithdrawalExecutor, executor);
  assert.equal(revision.sourceCommit, rerun.sourceCommit);
  assert.deepEqual(revision.previous, first);
  assert.deepEqual(revision.retiredExecutors, [
    { plainWithdrawalExecutor: receipt.plainWithdrawalExecutor, withdrawalSubsidy: null, revision: first }]);
  assert.equal(revision.anchorSha256, original.anchorSha256);
  assert.deepEqual(revision.l2Deployment, original.l2Deployment, 'the first run stays the token evidence');

  const repeat = publish(revised, rerun.sourceCommit);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.deepEqual(JSON.parse(repeat.stdout), ref);
  const current = invoke('core_current', [bucket, 'brg-dev-cust-008', output], rerun.sourceCommit);
  assert.equal(current.status, 0, current.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path.join(output, 'current-core-ref.json'), 'utf8')), ref);
  assert.deepEqual(JSON.parse(readFileSync(path.join(output, 'current-core.json'), 'utf8')), revision);

  // Returning to the retired executor takes it off the retired list.
  const reverted = publish(rerun, rerun.sourceCommit);
  assert.equal(reverted.status, 0, reverted.stderr);
  assert.deepEqual(stored(JSON.parse(reverted.stdout).path).retiredExecutors, [
    { plainWithdrawalExecutor: executor, withdrawalSubsidy: null, revision: ref }]);

  for (const [field, value] of [['portal', `0x${'9'.repeat(40)}`], ['fpcFunder', `0x${'8'.repeat(40)}`],
    ['frozenNotesRefundVkSha256', '7'.repeat(64)]] as const) {
    const fixed = publish({ ...revised, [field]: value,
      l2Deployment: field === 'portal' ? { ...revised.l2Deployment, portal: value } : revised.l2Deployment },
    rerun.sourceCommit);
    assert.notEqual(fixed.status, 0);
    assert.match(fixed.stderr, new RegExp(`${field} is fixed for brg-dev-cust-008`));
  }
  const newClass = publish({ ...revised, l2Artifact: { ...revised.l2Artifact, classId: `0x${'b'.repeat(64)}` },
    l2Deployment: { ...revised.l2Deployment, classId: `0x${'b'.repeat(64)}` } }, rerun.sourceCommit);
  assert.notEqual(newClass.status, 0);
  assert.match(newClass.stderr, /l2Artifact is fixed/);
});

test('a core plan for a deployed bridge may redeploy only periphery contracts', t => {
  const { output, invoke } = fixture(t);
  const portal = `0x${'2'.repeat(40)}`;
  const fixed = ['external:registry', 'external:underlying', 'contract:certManager', 'contract:nitroValidator',
    'contract:fpcFunder', 'contract:oxidePortal', 'contract:frozenNotesRelations', 'contract:frozenNotesVerifier',
    'contract:frozenDepositRelations', 'contract:frozenDepositVerifier', 'contract:unprocessedDepositRelations',
    'contract:unprocessedDepositVerifier'];
  const resource = (id: string, action = 'reuse') =>
    ({ id, action, address: id === 'contract:oxidePortal' ? portal : `0x${'1'.repeat(40)}` });
  const check = (resources: unknown[], current = portal) => {
    const file = path.join(output, 'plan.json');
    writeFileSync(file, JSON.stringify({ resources }));
    return invoke('check_core_plan', [file, current], 'a'.repeat(40));
  };
  const reuse = fixed.map(id => resource(id));
  const kept = check([...reuse, resource('contract:plainWithdrawalExecutor'), resource('contract:proverSubsidy')]);
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(kept.stdout, /deploying nothing/);
  const periphery = check([...reuse, resource('contract:plainWithdrawalExecutor', 'deploy'),
    resource('contract:withdrawalSubsidy', 'deploy'), resource('external:withdrawalPriceFeed')]);
  assert.equal(periphery.status, 0, periphery.stderr);
  assert.match(periphery.stdout, /contract:plainWithdrawalExecutor, contract:withdrawalSubsidy/);

  const redeployed = check(fixed.map(id => resource(id, id === 'contract:fpcFunder' ? 'deploy' : 'reuse')));
  assert.notEqual(redeployed.status, 0);
  assert.match(redeployed.stderr, /contract:fpcFunder would deploy; .*new bridge ID/);
  const conflict = check([...reuse, resource('contract:proverSubsidy', 'conflict')]);
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /contract:proverSubsidy would conflict/);
  const unknown = check([...reuse, resource('contract:newPeriphery', 'deploy')]);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /unknown core resource contract:newPeriphery/);
  const missing = check(reuse.filter(item => item.id !== 'contract:nitroValidator'));
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /core plan has no contract:nitroValidator/);
  const otherPortal = check(reuse, `0x${'9'.repeat(40)}`);
  assert.notEqual(otherPortal.status, 0);
  assert.match(otherPortal.stderr, /another Portal/);
});
