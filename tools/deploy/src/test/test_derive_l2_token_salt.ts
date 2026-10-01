import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claimFpcSalt } from '../derive_claim_fpc_address.js';
import { deriveL2TokenSalt } from '../derive_l2_token_salt.js';

test('L2 token salt is pinned to the environment and bridge ID and separate from ClaimFPC', () => {
  const salt = deriveL2TokenSalt('dev', 'brg-001');
  assert.equal(salt, '0x284d885ef1434e06f196c2e6f6afdb0b1ecea65c8617c15f2dee29de3b4f0e7f');
  assert.notEqual(salt, deriveL2TokenSalt('dev', 'brg-002'));
  assert.notEqual(salt, deriveL2TokenSalt('staging', 'brg-001'));
  assert.notEqual(salt, claimFpcSalt('dev', 'brg-001'));
  assert.throws(() => deriveL2TokenSalt('dev', 'brg-dev-001'), /bridge ID/);
});
