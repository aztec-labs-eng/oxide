import { describe, expect, it } from '@jest/globals';

import { warmProver } from './warm_prover.js';

describe('warmProver', () => {
  it('rejects rather than silently falling back to wasm when the native binary is missing', async () => {
    const priorBbBinaryPath = process.env.BB_BINARY_PATH;
    process.env.BB_BINARY_PATH = '/nonexistent/bb';
    try {
      await expect(warmProver()).rejects.toThrow();
    } finally {
      if (priorBbBinaryPath === undefined) {
        delete process.env.BB_BINARY_PATH;
      } else {
        process.env.BB_BINARY_PATH = priorBbBinaryPath;
      }
    }
  });
});
