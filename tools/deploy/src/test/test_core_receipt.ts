import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { root } from '../lib/commands.js';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const fakeGit = `#!/usr/bin/env node
const command = process.argv[2];
if (command === 'rev-parse') console.log(process.env.FAKE_COMMIT);
else if (command === 'status' && process.env.FAKE_DIRTY === '1') console.log(' M source.ts');
else if (command !== 'status' && command !== 'check-ignore') process.exit(2);
`;
const fakeAws = `#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const index = flag => args.indexOf(flag);
const value = flag => args[index(flag) + 1];
if (args[0] !== 's3api' || value('--region') !== 'eu-west-2') process.exit(2);
const object = process.env.FAKE_S3_OBJECT;
const keyFile = process.env.FAKE_S3_KEY;
const key = value('--key');
const storedKey = existsSync(keyFile) ? readFileSync(keyFile, 'utf8') : null;
if (args[1] === 'list-objects-v2') {
  console.log(JSON.stringify({ IsTruncated: false,
    Contents: storedKey?.startsWith(value('--prefix')) ? [{ Key: storedKey }] : [] }));
} else if (args[1] === 'put-object') {
  if (existsSync(object)) { console.error('PreconditionFailed'); process.exit(1); }
  const bytes = readFileSync(value('--body'));
  if (createHash('sha256').update(bytes).digest('base64') !== value('--checksum-sha256')) process.exit(3);
  writeFileSync(object, bytes);
  writeFileSync(keyFile, key);
  console.log(JSON.stringify({ VersionId: 'original-v1' }));
} else if (args[1] === 'head-object') {
  if (!existsSync(object) || key !== storedKey) process.exit(4);
  console.log(JSON.stringify({ ChecksumSHA256: createHash('sha256').update(readFileSync(object)).digest('base64') }));
} else if (args[1] === 'get-object') {
  if (key === process.env.FAKE_TARGET_KEY) {
    writeFileSync(args[index('--key') + 2], readFileSync(process.env.FAKE_TARGET_OBJECT));
    console.log('{}');
    process.exit(0);
  }
  if (!existsSync(object) || key !== storedKey) process.exit(5);
  writeFileSync(args[index('--key') + 2], readFileSync(object));
  console.log('{}');
} else process.exit(6);
`;

test('core receipt publication reuses the original pinned object across clean reruns', t => {
  mkdirSync(path.join(root, 'dist'), { recursive: true });
  const output = mkdtempSync(path.join(root, 'dist/core-receipt-test-'));
  const fake = mkdtempSync(path.join(os.tmpdir(), 'oxide-core-s3-test-'));
  t.after(() => { rmSync(output, { recursive: true, force: true }); rmSync(fake, { recursive: true, force: true }); });
  const bin = path.join(fake, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'git'), fakeGit, { mode: 0o755 });
  writeFileSync(path.join(bin, 'aws'), fakeAws, { mode: 0o755 });
  const object = path.join(fake, 'object.json');
  const keyFile = path.join(fake, 'key.txt');
  const firstCommit = 'a'.repeat(40);
  const targetFile = path.join(root, 'deployments/targets/brg-dev-cust-005.json');
  const targetBytes = readFileSync(targetFile);
  const targetSha = createHash('sha256').update(targetBytes).digest('hex');
  const targetRef = { path: `oxide-poc/dev/deployments/targets/brg-dev-cust-005/${targetSha}.json`,
    sha256: targetSha };
  const receipt = {
    schemaVersion: 3, stage: 'core', environment: 'dev', bridgeId: 'brg-dev-cust-005',
    workspace: 'dev__brg-dev-cust-005', sourceCommit: firstCommit,
    targetSha256: targetSha, target: targetRef, l1ChainId: 11155111,
    l1GenesisHash: '0x25a5cc106eea7138acab33231d7160d69cb777ee0c2c553fcddf5138993e6dd9',
    rollupVersion: '1821665230',
    rollup: '0xD73A91bdcF6891C7642F3e460036e1ef2CC23178', portal: `0x${'2'.repeat(40)}`,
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
    portalDeployment: { blockNumber: '11796733', transactionHash: `0x${'b'.repeat(64)}`,
      blockHash: `0x${'c'.repeat(64)}`, codeHash: `0x${'d'.repeat(64)}` },
    l2Artifact: { path: `oxide-poc/dev/artifacts/contracts/l2-token/${'e'.repeat(64)}/OxideToken.json`,
      sha256: 'e'.repeat(64), classId: `0x${'a'.repeat(64)}` },
    claimFpc: { beneficiary: `0x${'7'.repeat(64)}`,
      classId: `0x${'8'.repeat(64)}`, salt: `0x${'9'.repeat(64)}` },
  };
  const candidate = path.join(output, 'core.json');
  const refFile = path.join(output, 'core-ref.json');
  const invoke = (command: string, args: string[], commit: string, dirty = false,
    remoteTarget = targetFile) =>
    spawnSync(process.execPath, [cli, command, ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
        FAKE_COMMIT: commit, FAKE_DIRTY: dirty ? '1' : '0',
        FAKE_S3_OBJECT: object, FAKE_S3_KEY: keyFile,
        FAKE_TARGET_KEY: targetRef.path, FAKE_TARGET_OBJECT: remoteTarget,
        AWS_REGION: 'eu-west-2' },
    });
  const firstBytes = Buffer.from(`${JSON.stringify(receipt)}\n`);
  writeFileSync(candidate, firstBytes);
  const initial = invoke('publish_core_receipt', [candidate, 'oxidepoc-releases-dev-test'], firstCommit);
  assert.equal(initial.status, 0, initial.stderr);
  const ref = JSON.parse(initial.stdout);
  assert.equal(ref.path, `oxide-poc/dev/deployments/bridge/brg-dev-cust-005/${createHash('sha256').update(firstBytes).digest('hex')}.json`);
  writeFileSync(refFile, initial.stdout);

  const secondCommit = 'd'.repeat(40);
  const reused = { ...receipt, sourceCommit: secondCommit,
    l2Deployment: { ...receipt.l2Deployment, action: 'reused', txHash: undefined },
    initialization: { action: 'reused', txHash: null } };
  writeFileSync(candidate, JSON.stringify(reused));
  const retry = invoke('publish_core_receipt', [candidate, 'oxidepoc-releases-dev-test'], secondCommit);
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout), ref);

  const { plainWithdrawalExecutor: _executor, ...withoutExecutor } = receipt;
  writeFileSync(candidate, JSON.stringify(withoutExecutor));
  const missing = invoke('publish_core_receipt', [candidate, 'oxidepoc-releases-dev-test'], secondCommit);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /plainWithdrawalExecutor/);
  const { certManager: _certManager, ...withoutCertManager } = receipt;
  writeFileSync(candidate, JSON.stringify(withoutCertManager));
  const missingCertManager = invoke('publish_core_receipt', [candidate, 'oxidepoc-releases-dev-test'], secondCommit);
  assert.notEqual(missingCertManager.status, 0);
  assert.match(missingCertManager.stderr, /certManager/);

  const fetched = path.join(output, 'fetched.json');
  const download = invoke('fetch_core_receipt', [refFile, fetched, 'oxidepoc-releases-dev-test'], secondCommit);
  assert.equal(download.status, 0, download.stderr);
  assert.deepEqual(readFileSync(fetched), firstBytes);
  assert.equal(JSON.parse(readFileSync(fetched, 'utf8')).initialization.txHash, receipt.initialization.txHash);

  const corruptedTarget = path.join(fake, 'corrupted-target.json');
  writeFileSync(corruptedTarget, Buffer.concat([targetBytes, Buffer.from(' ')]));
  const targetMismatch = invoke('fetch_core_receipt', [refFile,
    path.join(output, 'corrupted-target-core.json'), 'oxidepoc-releases-dev-test'],
  secondCommit, false, corruptedTarget);
  assert.notEqual(targetMismatch.status, 0);
  assert.match(targetMismatch.stderr, /catalog SHA256 mismatch/);

  const badRef = path.join(output, 'bad-ref.json');
  writeFileSync(badRef, JSON.stringify({ ...ref, sha256: '0'.repeat(64) }));
  const tampered = invoke('fetch_core_receipt', [badRef, path.join(output, 'bad.json'),
    'oxidepoc-releases-dev-test'], secondCommit);
  assert.notEqual(tampered.status, 0);
  assert.match(tampered.stderr, /content addressed|SHA256/);

  const changed = { ...reused, portal: `0x${'e'.repeat(40)}`,
    l2Deployment: { ...reused.l2Deployment, portal: `0x${'e'.repeat(40)}` } };
  writeFileSync(candidate, JSON.stringify(changed));
  const mismatch = invoke('publish_core_receipt', [candidate, 'oxidepoc-releases-dev-test'], secondCommit);
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /different deployment facts/);
  const dirty = invoke('publish_core_receipt', [candidate, 'oxidepoc-releases-dev-test'], secondCommit, true);
  assert.notEqual(dirty.status, 0);
  assert.match(dirty.stderr, /clean, committed source tree/);
});
