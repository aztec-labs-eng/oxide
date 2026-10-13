import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../bash/tee/tee_pcr0_approval.sh', import.meta.url));
const portal = `0x${'1'.repeat(40)}`;
const owner = `0x${'2'.repeat(40)}`;
const pcrHash = `0x${'3'.repeat(64)}`;
const codeHash = `0x${'4'.repeat(64)}`;
const eventTopic = `0x${'5'.repeat(64)}`;
const txHash = `0x${'6'.repeat(64)}`;
const rollup = `0x${'8'.repeat(40)}`;

const fakeNode = `#!/bin/sh
if [ "$2" = check_checkpointed_l2_token ]; then
  printf '%s %s %s %s\\n' "$3" "$4" "$5" "$6" >> "$FAKE_CHECKPOINTED_LOG"
  if [ "$FAKE_CHECKPOINTED_FAIL" = true ]; then
    echo 'L2 token is absent at the checkpointed tip' >&2
    exit 1
  fi
  echo '{"checkpointedBlock":123}'
  exit 0
fi
exec '${process.execPath}' "$@"
`;

const fakeBridgepack = `#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] !== 'yarn' || args[1] !== 'deploy' || args[2] !== 'fetch_catalog_object') process.exit(2);
const ref = JSON.parse(readFileSync(args[3], 'utf8'));
const bytes = Buffer.from(ref.path.includes('/deployments/host/') ? process.env.FAKE_HOST : process.env.FAKE_BRIDGE, 'base64');
if (createHash('sha256').update(bytes).digest('hex') !== ref.sha256) {
  console.error('catalog SHA256 mismatch'); process.exit(1);
}
writeFileSync(args[4], bytes);
`;

const fakeCast = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const command = args[0];
const approved = () => readFileSync(process.env.FAKE_STATE, 'utf8').trim();
if (command === 'keccak') console.log(args[1] === '0x6000' ? process.env.FAKE_CODE_HASH : process.env.FAKE_PCR_HASH);
else if (command === 'block-number') console.log('100');
else if (command === 'chain-id') console.log('1');
else if (command === 'code') console.log('0x6000');
else if (command === 'to-dec') console.log(args[1]);
else if (command === 'calldata') console.log('0x1234');
else if (command === 'sig-event') console.log(process.env.FAKE_EVENT_TOPIC);
else if (command === 'wallet' && args[1] === 'address') console.log(process.env.FAKE_SIGNER);
else if (command === 'call') {
  if (args.includes('owner()(address)')) console.log(process.env.FAKE_OWNER);
  else if (args.includes('ROLLUP()(address)')) console.log(process.env.FAKE_ROLLUP);
  else if (args.includes('ROLLUP_VERSION()')) console.log('0');
  else if (args.includes('$initialized()(bool)')) console.log('true');
  else if (args.includes('$l2Portal()(bytes32)')) console.log(process.env.FAKE_L2_PORTAL);
  else if (args.includes('$approvedTeePcr0(bytes32)(bool)')) console.log(approved());
  else if (args.includes('approveTeePcr0(bytes32)') && args.includes('--from')) console.log('0x');
  else process.exit(3);
} else if (command === 'send') {
  appendFileSync(process.env.FAKE_SEND_LOG, 'send\\n');
  writeFileSync(process.env.FAKE_STATE, 'true');
  console.log(process.env.FAKE_TX_HASH);
} else if (command === 'receipt') {
  console.log(JSON.stringify({ transactionHash: process.env.FAKE_TX_HASH,
    from: process.env.FAKE_OWNER, to: process.env.FAKE_PORTAL, status: '0x1',
    blockNumber: '0x65', logs: [{ address: process.env.FAKE_PORTAL,
      topics: [process.env.FAKE_EVENT_TOPIC, process.env.FAKE_PCR_HASH] }] }));
} else if (command === 'tx') {
  console.log(JSON.stringify({ hash: process.env.FAKE_TX_HASH, from: process.env.FAKE_OWNER,
    to: process.env.FAKE_PORTAL, input: '0x1234' }));
} else process.exit(4);
`;

function fixture(t: TestContext) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-tee-pcr0-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'corepack'), fakeBridgepack, { mode: 0o755 });
  writeFileSync(path.join(bin, 'cast'), fakeCast, { mode: 0o755 });
  writeFileSync(path.join(bin, 'node'), fakeNode, { mode: 0o755 });

  const commit = 'a'.repeat(40);
  const anchor = 'c'.repeat(64);
  const bridge = Buffer.from(
    JSON.stringify({
      kind: 'bridge',
      id: 'brg-v1',
      stage: 'verified',
      anchorSha256: anchor,
      portal,
      token: `0x${'7'.repeat(64)}`,
      l1ChainId: 1,
      rollupVersion: '0',
    }),
  );
  const bridgeSha = createHash('sha256').update(bridge).digest('hex');
  const bridgeRef = { path: `oxide-poc/dev/deployments/bridge/brg-v1/${bridgeSha}.json`, sha256: bridgeSha };
  const eifSha = 'b'.repeat(64);
  const host = Buffer.from(
    JSON.stringify({
      environment: 'dev',
      hostReleaseId: 'enc-001-001',
      sourceCommit: commit,
      requires: { bridge: { kind: 'bridge', id: 'brg-v1', pin: 'identity', ref: bridgeRef, anchorSha256: anchor } },
      eif: { path: `oxide-poc/dev/artifacts/host/eif/${eifSha}/oxide.eif`, sha256: eifSha },
      bridgeContext: {
        PORTAL_ADDRESS: portal,
        L2_TOKEN_ADDRESS: `0x${'7'.repeat(64)}`,
        L1_CHAIN_ID: '1',
        ROLLUP_VERSION: '0',
      },
      measurements: { PCR0: 'A'.repeat(96), PCR1: 'B'.repeat(96), PCR2: 'C'.repeat(96) },
    }),
  );
  const hostSha = createHash('sha256').update(host).digest('hex');
  const reference = path.join(directory, 'reference.json');
  const state = path.join(directory, 'approved');
  const sendLog = path.join(directory, 'sends');
  const checkpointedLog = path.join(directory, 'checkpointed-checks');
  const hashFile = path.join(directory, 'transaction-hash.txt');
  writeFileSync(
    reference,
    JSON.stringify({ path: `oxide-poc/dev/deployments/host/enc-001-001/${hostSha}.json`, sha256: hostSha }),
  );
  writeFileSync(state, 'false');

  const invoke = (mode: string, extra: string[] = [], overrides: Record<string, string> = {}) =>
    spawnSync('bash', [script, mode, reference, ...extra], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
        AWS_REGION: 'eu-west-2',
        TARGET_ENVIRONMENT: 'dev',
        ENCLAVE_RELEASE_BUCKET: 'test-bucket',
        L1_RPC_URL: 'http://fake.invalid',
        AZTEC_NODE_URL: 'http://fake-aztec.invalid',
        OWNER_KEYSTORE: path.join(directory, 'owner.json'),
        OWNER_KEYSTORE_PASSWORD_FILE: path.join(directory, 'password'),
        APPROVAL_TX_HASH_FILE: hashFile,
        FAKE_HOST: host.toString('base64'),
        FAKE_BRIDGE: bridge.toString('base64'),
        FAKE_STATE: state,
        FAKE_SEND_LOG: sendLog,
        FAKE_PORTAL: portal,
        FAKE_OWNER: owner,
        FAKE_ROLLUP: rollup,
        FAKE_CHECKPOINTED_LOG: checkpointedLog,
        FAKE_SIGNER: owner,
        FAKE_PCR_HASH: pcrHash,
        FAKE_CODE_HASH: codeHash,
        FAKE_L2_PORTAL: `0x${'7'.repeat(64)}`,
        FAKE_EVENT_TOPIC: eventTopic,
        FAKE_TX_HASH: txHash,
        ...overrides,
      },
    });
  return { reference, sendLog, checkpointedLog, hashFile, invoke };
}

test('simulation verifies the pinned host release and does not send', t => {
  const f = fixture(t);
  const result = f.invoke('simulate');
  assert.equal(result.status, 0, result.stderr);
  const record = JSON.parse(result.stdout);
  assert.equal(record.status, 'ready');
  assert.equal(record.pcr0Hash, pcrHash);
  assert.equal(record.transactionSent, false);
  assert.equal(existsSync(f.sendLog), false);
  assert.equal(existsSync(f.checkpointedLog), false);
});

test('approval checks the signer, receipt, calldata, event, and readback', t => {
  const f = fixture(t);
  const result = f.invoke('approve');
  assert.equal(result.status, 0, result.stderr);
  const record = JSON.parse(result.stdout);
  assert.equal(record.status, 'approved');
  assert.equal(record.transactionHash, txHash);
  assert.equal(record.transactionSent, true);
  assert.equal(record.checkpointedToken.checkpointedBlock, 123);
  assert.equal(readFileSync(f.checkpointedLog, 'utf8'), `0x${'7'.repeat(64)} ${portal} 1 ${rollup}\n`);
  assert.equal(readFileSync(f.hashFile, 'utf8').trim(), txHash);
  assert.equal(readFileSync(f.sendLog, 'utf8'), 'send\n');

  const retry = f.invoke('approve');
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(JSON.parse(retry.stdout).status, 'alreadyApproved');
  assert.equal(readFileSync(f.sendLog, 'utf8'), 'send\n');

  const recovery = f.invoke('approve', [txHash]);
  assert.equal(recovery.status, 0, recovery.stderr);
  assert.equal(JSON.parse(recovery.stdout).transactionHash, txHash);
  assert.equal(readFileSync(f.sendLog, 'utf8'), 'send\n');
});

test('a renounced Portal still reports a PCR0 it approved earlier', t => {
  const f = fixture(t);
  const renounced = { FAKE_OWNER: `0x${'0'.repeat(40)}` };
  const unapproved = f.invoke('simulate', [], renounced);
  assert.notEqual(unapproved.status, 0);
  assert.match(unapproved.stderr, /this PCR0 can no longer be approved/);

  assert.equal(f.invoke('approve').status, 0);
  for (const mode of ['simulate', 'approve']) {
    const result = f.invoke(mode, [], renounced);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, 'alreadyApproved');
  }
  const recovery = f.invoke('approve', [txHash], renounced);
  assert.notEqual(recovery.status, 0);
  assert.match(recovery.stderr, /without a transaction hash/);
  assert.equal(readFileSync(f.sendLog, 'utf8'), 'send\n');
});

test('rejects mismatched host bytes and an incorrect keystore signer', t => {
  const f = fixture(t);
  const ref = JSON.parse(readFileSync(f.reference, 'utf8'));
  ref.sha256 = '0'.repeat(64);
  writeFileSync(f.reference, JSON.stringify(ref));
  const mismatch = f.invoke('approve');
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /catalog SHA256 mismatch/);
  assert.equal(existsSync(f.sendLog), false);

  const wrongPortal = fixture(t);
  const recipient = wrongPortal.invoke('approve', [], { FAKE_L2_PORTAL: `0x${'9'.repeat(64)}` });
  assert.notEqual(recipient.status, 0);
  assert.match(recipient.stderr, /Portal L2 recipient differs from manifest/);
  assert.equal(existsSync(wrongPortal.sendLog), false);

  const correct = fixture(t);
  const signer = correct.invoke('approve', [], { FAKE_SIGNER: `0x${'8'.repeat(40)}` });
  assert.notEqual(signer.status, 0);
  assert.match(signer.stderr, /keystore signer differs/);
  assert.equal(existsSync(correct.sendLog), false);

  const uncheckpointed = fixture(t);
  const gate = uncheckpointed.invoke('approve', [], { FAKE_CHECKPOINTED_FAIL: 'true' });
  assert.notEqual(gate.status, 0);
  assert.match(gate.stderr, /L2 token is absent at the checkpointed tip/);
  assert.equal(existsSync(uncheckpointed.sendLog), false);
});
