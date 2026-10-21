import { describe, expect, it } from '@jest/globals';

import { claimFpcNotConfigured } from './claim_fpc.js';
import { ProbeSkipped } from './runner.js';

describe('claimFpcNotConfigured', () => {
  it('skips the probe', async () => {
    await expect(claimFpcNotConfigured()).rejects.toBeInstanceOf(ProbeSkipped);
  });
});
