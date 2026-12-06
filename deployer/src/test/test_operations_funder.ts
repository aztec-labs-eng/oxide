import assert from 'node:assert/strict';
import { test } from 'node:test';

import { l2AccountKeys, topUpAmount } from '../lib/operations_funder.js';

test('a key is topped up to its target only when it falls below its minimum', () => {
  assert.equal(topUpAmount(0n, 2n, 5n), 5n);
  assert.equal(topUpAmount(1n, 2n, 5n), 4n);
  // At or above the minimum, even below the target, nothing is sent: reruns cost nothing.
  assert.equal(topUpAmount(2n, 2n, 5n), 0n);
  assert.equal(topUpAmount(3n, 2n, 5n), 0n);
  assert.equal(topUpAmount(9n, 2n, 5n), 0n);
  assert.throws(() => topUpAmount(0n, 6n, 5n), /minimum is above its target/);
});

test('the L2 deployer secret is a bare secret with salt zero; other accounts store their salt', () => {
  const secret = `0x${'11'.repeat(32)}`;
  const salt = `0x${'22'.repeat(32)}`;
  const deployer = l2AccountKeys('l2-deployer', `${secret}\n`);
  assert.equal(deployer.secret.toString(), secret);
  assert.ok(deployer.salt.isZero());
  assert.equal(deployer.initializerless, true);
  const registrar = l2AccountKeys('initializerless', JSON.stringify({ secret, salt }));
  assert.equal(registrar.salt.toString(), salt);
  assert.equal(registrar.initializerless, true);
  assert.equal(l2AccountKeys('schnorr', JSON.stringify({ secret, salt })).initializerless, false);
  assert.throws(() => l2AccountKeys('l2-deployer', JSON.stringify({ secret, salt })), /L2 deployer secret/);
});
