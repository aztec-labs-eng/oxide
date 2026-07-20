import { createLogger } from '@aztec/foundation/log';

import { describe, expect, it } from '@jest/globals';

import { startPollLoop } from './poll_loop.js';

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

describe('startPollLoop', () => {
  it('runs the function immediately without waiting for the first interval', async () => {
    let calls = 0;
    const runner = startPollLoop(
      () => {
        calls++;
        return Promise.resolve();
      },
      { pollIntervalMs: 10_000 },
    );

    await sleep(10);
    expect(calls).toBe(1);
    await runner.stop();
  });

  it('runs again after the interval elapses', async () => {
    let calls = 0;
    const runner = startPollLoop(
      () => {
        calls++;
        return Promise.resolve();
      },
      { pollIntervalMs: 20 },
    );

    await sleep(60);
    await runner.stop();

    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('logs a thrown error and keeps the loop running', async () => {
    let calls = 0;
    const runner = startPollLoop(
      () => {
        calls++;
        if (calls === 1) {
          return Promise.reject(new Error('boom'));
        }
        return Promise.resolve();
      },
      { pollIntervalMs: 10, log: createLogger('test') },
    );

    await sleep(30);
    await runner.stop();

    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('stop waits for the in-flight run to finish', async () => {
    let finished = false;
    const runner = startPollLoop(
      async () => {
        await sleep(30);
        finished = true;
      },
      { pollIntervalMs: 10_000 },
    );

    await sleep(5);
    await runner.stop();

    expect(finished).toBe(true);
  });
});
