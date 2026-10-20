import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { privateKeyToAccount } from 'viem/accounts';

import { root } from '../lib/commands.js';
import {
  type Expected,
  type Import,
  type Present,
  keystoreAddress,
  keystoreSecret,
  planImport,
  rawKey,
} from '../names/import_legacy_keys.js';
import { hex } from './fixtures.js';

const key = (digit: string) => hex(digit, 64) as `0x${string}`;
const addressOf = (privateKey: `0x${string}`) => privateKeyToAccount(privateKey).address.toLowerCase();
const owner = key('1');
const operator = key('2');
const domain = key('3');

test('an imported key becomes a seeder keystore that the pipeline decrypts', t => {
  const secret = keystoreSecret(owner);
  assert.equal(keystoreAddress(secret), addressOf(owner));
  const { keystore, password } = JSON.parse(secret) as { keystore: string; password: string };
  assert.equal(keystoreAddress(JSON.stringify({ keystore, password: `${password}x` })), undefined);
  assert.equal(keystoreAddress('not json'), undefined);
  if (spawnSync('cast', ['--version']).error) {
    t.skip('needs Foundry');
    return;
  }
  const decrypted = spawnSync('bash', [path.join(root, 'deployer/bash/shared/decrypt_keystore.sh')], {
    encoding: 'utf8',
    env: { ...process.env, OWNER_KEYSTORE_JSON: keystore, OWNER_KEYSTORE_PASSWORD: password },
  });
  assert.equal(decrypted.status, 0, decrypted.stderr);
  assert.equal(decrypted.stdout.trim(), owner);
});

test('an earlier secret must hold a raw private key', () => {
  assert.equal(rawKey(`  ${owner.slice(2).toUpperCase()}\n`, 's'), owner);
  assert.equal(rawKey(owner, 's'), owner);
  assert.throws(() => rawKey('{"key":"x"}', 'oxide/x/key'), /oxide\/x\/key does not hold a raw private key/);
});

const expected: Expected = {
  NAME_OWNER: addressOf(owner),
  DOMAIN_OWNER: addressOf(domain),
  isResolverOperator: candidate => candidate === addressOf(operator),
};
const empty: Present = { NAME_OWNER: {}, DOMAIN_OWNER: {}, RESOLVER_OPERATOR: {} };
const imported = (role: Import['role'], privateKey: `0x${string}`): Import => ({
  role,
  secret: `old/${role}`,
  key: privateKey,
  address: addressOf(privateKey),
});

test('each imported key must sign as its role in the adopted contracts', () => {
  const both = [imported('NAME_OWNER', owner), imported('RESOLVER_OPERATOR', operator)];
  const actions = planImport(both, expected, empty, false);
  assert.deepEqual(
    actions.map(action => [action.role, action.address, action.writeSetting, action.writeKeystore]),
    [
      ['NAME_OWNER', addressOf(owner), true, true],
      ['DOMAIN_OWNER', addressOf(domain), true, false],
      ['RESOLVER_OPERATOR', addressOf(operator), true, true],
    ],
  );
  // Without its key, the domain owner gets only its address, and the plan says why.
  assert.match(actions[1]!.note!, /cannot sign name claims/);
  assert.throws(
    () => planImport([imported('NAME_OWNER', operator)], expected, empty, false),
    /old\/NAME_OWNER gives .*, but the adopted NameRegistry expects .* as its NAME_OWNER/,
  );
  assert.throws(
    () => planImport([imported('RESOLVER_OPERATOR', owner)], expected, empty, false),
    /has no resolver operator entry in the adopted AccountMetadataRegistry/,
  );
  assert.throws(
    () => planImport([imported('DOMAIN_OWNER', owner)], expected, empty, false),
    /expects .* as its DOMAIN_OWNER/,
  );
  const withDomain = planImport([imported('DOMAIN_OWNER', domain)], expected, empty, false);
  assert.deepEqual(withDomain.map(action => [action.role, action.writeKeystore]), [['DOMAIN_OWNER', true]]);
});

test('the import keeps equal values and replaces others only with rotate', () => {
  const settled: Present = {
    NAME_OWNER: { setting: addressOf(owner).toUpperCase().replace('0X', '0x'), keystore: addressOf(owner) },
    DOMAIN_OWNER: { setting: addressOf(domain) },
    RESOLVER_OPERATOR: {},
  };
  const kept = planImport([imported('NAME_OWNER', owner)], expected, settled, false);
  assert.deepEqual(kept.map(action => [action.role, action.writeSetting, action.writeKeystore]), [
    ['NAME_OWNER', false, false],
    ['DOMAIN_OWNER', false, false],
  ]);
  const other: Present = { ...empty, NAME_OWNER: { setting: hex('9', 40), keystore: hex('9', 40) } };
  assert.throws(
    () => planImport([imported('NAME_OWNER', owner)], expected, other, false),
    /already holds NAME_OWNER=0x9{40} and NAME_OWNER_KEYSTORE \(0x9{40}\); keep a copy, then run again with --rotate/,
  );
  const rotated = planImport([imported('NAME_OWNER', owner)], expected, other, true);
  assert.deepEqual(rotated[0]!.replaces, [`NAME_OWNER=${hex('9', 40)}`, `NAME_OWNER_KEYSTORE (${hex('9', 40)})`]);
  const unreadable: Present = { ...empty, NAME_OWNER: { keystoreUnreadable: true } };
  assert.throws(() => planImport([imported('NAME_OWNER', owner)], expected, unreadable, false), /\(unreadable\)/);
});
