import { describe, expect, it } from '@jest/globals';

import type { StepFn } from '../runner.js';
import { sponsoredTxProbe } from './probe.js';

const steps: string[] = [];
const step: StepFn = async (name, fn) => {
  const value = await fn();
  steps.push(name);
  return value;
};

describe('sponsoredTxProbe', () => {
  it('sends one tx and waits for it', async () => {
    steps.length = 0;
    const mined: string[] = [];
    const probe = sponsoredTxProbe<string>(() =>
      Promise.resolve({ send: () => Promise.resolve('tx'), mined: tx => Promise.resolve(void mined.push(tx)) }),
    );
    await probe.run(step);
    expect(steps).toEqual(['setup', 'send', 'mined']);
    expect(mined).toEqual(['tx']);
  });
});
