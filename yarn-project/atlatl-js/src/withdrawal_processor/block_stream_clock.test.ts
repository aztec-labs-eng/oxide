import { describe, expect, it } from '@jest/globals';

import { BlockStreamClock } from './block_stream_clock.js';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('BlockStreamClock', () => {
  it('runs every subscriber on each tick and stops running an unsubscribed one', async () => {
    const clock = new BlockStreamClock(60);
    const ticks: string[] = [];
    const unsubscribeA = clock.subscribe(() => {
      ticks.push('a');
      return Promise.resolve();
    });
    clock.subscribe(() => {
      ticks.push('b');
      return Promise.resolve();
    });
    await sleep(70);
    expect(ticks.slice(-2)).toEqual(['a', 'b']);
    await unsubscribeA();
    const seen = ticks.length;
    await sleep(70);
    expect(ticks.slice(seen)).toEqual(['b']);
    await clock.stop();
    const count = ticks.length;
    await sleep(70);
    expect(ticks.length).toBe(count);
  });

  it('keeps ticking a fast subscriber while a slow one is still busy, without overlapping the slow one', async () => {
    const clock = new BlockStreamClock(10);
    let fast = 0;
    let slowInFlight = 0;
    let slowStarts = 0;
    let overlapped = false;
    clock.subscribe(() => {
      fast += 1;
      return Promise.resolve();
    });
    clock.subscribe(async () => {
      slowStarts += 1;
      slowInFlight += 1;
      overlapped ||= slowInFlight > 1;
      await sleep(80);
      slowInFlight -= 1;
    });
    await sleep(100);
    await clock.stop();
    expect(overlapped).toBe(false);
    expect(slowStarts).toBeLessThanOrEqual(2);
    expect(fast).toBeGreaterThanOrEqual(5);
  });

  it('unsubscribe waits for the sync that is in flight, and stop waits for every one', async () => {
    const clock = new BlockStreamClock(1_000);
    let finished = false;
    const unsubscribe = clock.subscribe(async () => {
      await sleep(50);
      finished = true;
    });
    await sleep(5);
    await unsubscribe();
    expect(finished).toBe(true);
    await clock.stop();
    let secondFinished = false;
    const second = new BlockStreamClock(1_000);
    second.subscribe(async () => {
      await sleep(50);
      secondFinished = true;
    });
    await sleep(5);
    await second.stop();
    expect(secondFinished).toBe(true);
  });

  it('a rejecting subscriber does not stop the others', async () => {
    const clock = new BlockStreamClock(10);
    let good = 0;
    clock.subscribe(() => Promise.reject(new Error('boom')));
    clock.subscribe(() => {
      good += 1;
      return Promise.resolve();
    });
    await sleep(55);
    await clock.stop();
    expect(good).toBeGreaterThanOrEqual(3);
  });
});
