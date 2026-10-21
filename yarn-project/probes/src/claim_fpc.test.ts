import { describe, expect, it } from '@jest/globals';

import { claimFpcSender, sponsoredFailure } from './claim_fpc.js';
import { ProbeSkipped } from './runner.js';

describe('sponsoredFailure', () => {
  it.each([
    ['Assertion failed: allowance exhausted', 'allowance_exhausted'],
    ['No active subscription for this rail', 'allowance_exhausted'],
    ['Gas settings exceed whitelist max_fee', 'fee_above_cap'],
    ['Failed to generate the proof', 'proof'],
    ['Tx dropped by P2P node', 'node_rejected'],
    ['Invalid tx: insufficient fee', 'node_rejected'],
    ['socket hang up', 'other'],
  ])('maps %s to %s', (message, reason) => {
    expect(sponsoredFailure(new Error(message))).toBe(reason);
  });
});

describe('claimFpcSender', () => {
  it('skips while no ClaimFPC artifact is available', async () => {
    await expect(claimFpcSender('0x01')).rejects.toBeInstanceOf(ProbeSkipped);
  });
});
