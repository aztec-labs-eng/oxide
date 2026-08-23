import { describe, expect, it } from '@jest/globals';

import { fundEnvironment } from './funding.js';

describe('fundEnvironment safety boundary', () => {
  it('refuses production apply before reading a key or external state', async () => {
    delete process.env.FUNDER_KEY;
    await expect(fundEnvironment({ env: 'prod', version: 'v1', plan: false })).rejects.toThrow(
      /production funding remains external/,
    );
  });
});
