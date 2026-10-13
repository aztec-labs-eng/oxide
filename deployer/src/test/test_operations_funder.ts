import assert from 'node:assert/strict';
import { test } from 'node:test';

import { topUpAmount } from '../lib/operations_funder.js';

test('a key is topped up to its target only when it falls below its minimum', () => {
  assert.equal(topUpAmount(0n, 2n, 5n), 5n);
  assert.equal(topUpAmount(1n, 2n, 5n), 4n);
  // At or above the minimum, even below the target, nothing is sent: reruns cost nothing.
  assert.equal(topUpAmount(2n, 2n, 5n), 0n);
  assert.equal(topUpAmount(3n, 2n, 5n), 0n);
  assert.equal(topUpAmount(9n, 2n, 5n), 0n);
  assert.throws(() => topUpAmount(0n, 6n, 5n), /minimum is above its target/);
});
