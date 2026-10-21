import { describe, expect, it } from '@jest/globals';

import { claimFpcSender } from './claim_fpc.js';
import { ProbeSkipped } from './runner.js';

describe('claimFpcSender', () => {
  it('skips while no ClaimFPC artifact is available', async () => {
    await expect(claimFpcSender('0x01')).rejects.toBeInstanceOf(ProbeSkipped);
  });
});
