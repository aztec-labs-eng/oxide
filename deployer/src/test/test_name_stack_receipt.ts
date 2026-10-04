import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { planRevision, publishRevision, unitDirectory } from '../lib/unit_record.js';
import {
  currentProvisioned,
  lastActivated,
  nameStackSecretEvidence,
  readNameStackCurrent,
} from '../resolver/name_stack_receipt.js';
import { nameStackUnit } from '../resolver/name_stack_record.js';
import { addBridge, addChannel, dependsOn, hex, memoryStore, portal } from './fixtures.js';

type Json = Record<string, unknown>;

const choices = {
  owner: portal,
  domainOwner: portal,
  initialBeneficiary: portal,
  depositFee: '1',
  registrationMin: '100',
  registrationFee: '20',
  registrationDepositFee: '10',
  metadataUpdateFee: '5',
};
const pin = { circuitSha256: 'c'.repeat(64), vkSha256: 'd'.repeat(64), verifierSha256: 'e'.repeat(64) };
const resolver = hex('5', 40);

function fixture() {
  const store = memoryStore();
  const { ref: bridgeRef } = addBridge(store, 'brg-v8');
  const channelRef = addChannel(store, 'chn-v8');
  const requires = {
    bridge: dependsOn(store, 'identity', bridgeRef),
    channel: dependsOn(store, 'identity', channelRef),
  };
  // An activation names its relayer by identity; nothing here reads the relayer's record.
  const relayerRef = store.add(unitDirectory('relayer', 'rly-v8'), {
    kind: 'relayer',
    id: 'rly-v8',
    anchorSha256: 'b'.repeat(64),
  });
  const provisioned = (values: Json = {}) => ({
    stage: 'provisioned',
    requires,
    contractChoices: choices,
    resolverPin: pin,
    contracts: { portalAddress: portal, resolverAddress: resolver },
    accountFactoryPins: { factory: hex('8', 40) },
    observed: { resolverPointer: hex('0', 40) },
    runtime: { watcher_instance_id: 'i-1' },
    ...values,
  });
  const activated = (provisionedRef: { path: string; sha256: string }, values: Json = {}) => ({
    stage: 'activated',
    requires: { ...requires, relayer: dependsOn(store, 'identity', relayerRef) },
    provisioned: provisionedRef,
    contractChoices: choices,
    resolverPin: pin,
    resolverPointer: resolver,
    resolverTxHash: hex('a', 64),
    ...values,
  });
  return { store, provisioned, activated };
}

test('the provisioned record behind the current revision is itself or the one an activation names', () => {
  const { store, provisioned, activated } = fixture();
  const first = store.addRecord(nameStackUnit, 'ns-v8', provisioned());
  assert.equal(currentProvisioned(store, readNameStackCurrent(store, 'ns-v8')!).previous, null);
  const activation = store.addRecord(nameStackUnit, 'ns-v8', activated(first), { previous: first });
  const behind = currentProvisioned(store, readNameStackCurrent(store, 'ns-v8')!);
  assert.equal(behind.stage, 'provisioned');
  assert.deepEqual(behind.runtime, { watcher_instance_id: 'i-1' });
  store.addRecord(nameStackUnit, 'ns-v8', activated(activation), { previous: activation });
  assert.throws(
    () => currentProvisioned(store, readNameStackCurrent(store, 'ns-v8')!),
    /activated receipt names another provisioned receipt/,
  );
});

test('re-provisioning an activated name stack publishes a provisioned successor that keeps the anchor', () => {
  const { store, provisioned, activated } = fixture();
  const first = store.addRecord(nameStackUnit, 'ns-v8', provisioned());
  assert.equal(lastActivated(store, readNameStackCurrent(store, 'ns-v8')!), undefined);
  const activation = store.addRecord(nameStackUnit, 'ns-v8', activated(first), { previous: first });
  const second = publishRevision(
    store,
    nameStackUnit,
    'ns-v8',
    provisioned({ runtime: { watcher_instance_id: 'i-2' } }),
    { expected: activation },
  );
  assert.equal(second.published, true);
  assert.equal(second.record.stage, 'provisioned');
  assert.deepEqual(second.record.previous, activation);
  assert.equal(second.record.requires.relayer, undefined);
  assert.deepEqual(readNameStackCurrent(store, 'ns-v8')!.ref, second.ref);
  assert.throws(
    () =>
      planRevision(
        store,
        nameStackUnit,
        'ns-v8',
        provisioned({ contractChoices: { ...choices, registrationFee: '21' } }),
      ),
    /contractChoices is fixed for ns-v8/,
  );
  // Re-activation takes the registry transaction from the last activation, past any provisioned revisions since.
  publishRevision(store, nameStackUnit, 'ns-v8', provisioned({ runtime: { watcher_instance_id: 'i-3' } }), {
    expected: second.ref,
  });
  const current = readNameStackCurrent(store, 'ns-v8')!;
  assert.equal(current.record.runtime && (current.record.runtime as Json).watcher_instance_id, 'i-3');
  assert.equal(lastActivated(store, current)?.resolverTxHash, hex('a', 64));
});

test('the provisioned receipt records the owner keystore actually selected by the deployment fallback', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'name-stack-secrets-'));
  const secretsFile = path.join(directory, 'secrets.json');
  const previousPath = process.env.PATH;
  const previousSecretsFile = process.env.FAKE_SECRETS;
  try {
    writeFileSync(
      path.join(directory, 'aws'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] !== 'secretsmanager' || args[1] !== 'get-secret-value') process.exit(2);
const id = args[args.indexOf('--secret-id') + 1];
const secret = JSON.parse(fs.readFileSync(process.env.FAKE_SECRETS, 'utf8'))[id];
if (!secret) {
  console.error('ResourceNotFoundException');
  process.exit(254);
}
const query = args[args.indexOf('--query') + 1];
if (query === 'VersionId') console.log(secret.VersionId);
else if (query === '{ARN:ARN,VersionId:VersionId}')
  console.log(JSON.stringify({ ARN: secret.ARN, VersionId: secret.VersionId }));
else console.log(JSON.stringify(secret));
`,
    );
    chmodSync(path.join(directory, 'aws'), 0o755);
    process.env.PATH = `${directory}:${previousPath}`;
    process.env.FAKE_SECRETS = secretsFile;
    const sharedName = 'oxide/dev/shared/portal-owner-keystore';
    const dedicatedName = 'oxide-resolver-dev-ns-v8/name-stack-owner-keystore';
    const shared = {
      ARN: 'arn:aws:secretsmanager:eu-west-2:537528034684:secret:shared-owner',
      VersionId: 'shared-v1',
      SecretString: JSON.stringify({ keystore: 'shared-key', password: 'shared-password' }),
    };
    const dedicated = {
      ARN: 'arn:aws:secretsmanager:eu-west-2:537528034684:secret:dedicated-owner',
      VersionId: 'dedicated-v1',
      SecretString: JSON.stringify({ keystore: 'dedicated-key', password: 'dedicated-password' }),
    };
    const db = { ARN: 'arn:db-app', VersionId: 'db-v1', SecretString: 'db-password' };
    const arns = { 'name-stack-owner-keystore': dedicated.ARN, 'db-app': db.ARN };
    const secrets = { [sharedName]: shared, [db.ARN]: db };

    writeFileSync(secretsFile, JSON.stringify(secrets));
    assert.deepEqual(nameStackSecretEvidence('dev', 'ns-v8', arns), {
      secretVersions: { 'db-app': 'db-v1', 'name-stack-owner-keystore': 'shared-v1' },
      ownerKeystoreSecret: { arn: shared.ARN, versionId: 'shared-v1' },
    });

    writeFileSync(secretsFile, JSON.stringify({ ...secrets, [dedicatedName]: dedicated }));
    assert.deepEqual(nameStackSecretEvidence('dev', 'ns-v8', arns), {
      secretVersions: { 'db-app': 'db-v1', 'name-stack-owner-keystore': 'dedicated-v1' },
      ownerKeystoreSecret: { arn: dedicated.ARN, versionId: 'dedicated-v1' },
    });
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousSecretsFile === undefined) delete process.env.FAKE_SECRETS;
    else process.env.FAKE_SECRETS = previousSecretsFile;
    rmSync(directory, { recursive: true, force: true });
  }
});
