import { readFileSync } from 'node:fs';

import { type CapsState, secondsUntilAvailable } from './caps.js';

interface Vector {
  name: string;
  rate: string;
  globalLimit: string;
  available: string;
  amount: string;
  seconds?: string;
}

// The same cases l1-contracts/test/core/CapsRefill.t.sol checks against Caps.sol.
const vectors = (
  JSON.parse(
    readFileSync(new URL('../../../l1-contracts/test/fixtures/caps_refill_vectors.json', import.meta.url), 'utf8'),
  ) as { cases: Vector[] }
).cases;

const state = (rate: bigint, globalLimit: bigint, available: bigint): CapsState => ({ rate, globalLimit, available });

describe('secondsUntilAvailable', () => {
  test('the shared vectors include every required case', () => {
    const names = vectors.map(v => v.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'exact fit',
        'one unit short',
        'shortfall rounds up',
        'full bucket from empty',
        'zero refill rate',
        'one unit above a full bucket',
      ]),
    );
  });

  test.each(vectors.map(v => [v.name, v] as const))('agrees with Caps.sol: %s', (_name, v) => {
    const wait = secondsUntilAvailable(
      state(BigInt(v.rate), BigInt(v.globalLimit), BigInt(v.available)),
      BigInt(v.amount),
    );
    expect(wait).toBe(v.seconds === undefined ? undefined : BigInt(v.seconds));
  });

  test('an amount that fits now needs no wait, even at a zero rate', () => {
    expect(secondsUntilAvailable(state(3n, 100n, 40n), 40n)).toBe(0n);
    expect(secondsUntilAvailable(state(3n, 100n, 40n), 0n)).toBe(0n);
    expect(secondsUntilAvailable(state(0n, 100n, 40n), 39n)).toBe(0n);
  });

  test('one unit short needs one second at any positive rate', () => {
    expect(secondsUntilAvailable(state(1n, 100n, 39n), 40n)).toBe(1n);
    expect(secondsUntilAvailable(state(10n ** 30n, 10n ** 40n, 39n), 40n)).toBe(1n);
  });

  test('the wait rounds up to whole seconds', () => {
    expect(secondsUntilAvailable(state(3n, 100n, 10n), 20n)).toBe(4n);
    expect(secondsUntilAvailable(state(3n, 100n, 10n), 22n)).toBe(4n);
    expect(secondsUntilAvailable(state(3n, 100n, 10n), 23n)).toBe(5n);
  });

  test('the full bucket is reachable and one unit more is not', () => {
    expect(secondsUntilAvailable(state(3n, 100n, 0n), 100n)).toBe(34n);
    expect(secondsUntilAvailable(state(3n, 100n, 0n), 101n)).toBeUndefined();
    expect(secondsUntilAvailable(state(3n, 100n, 100n), 101n)).toBeUndefined();
  });

  test('no wait suffices at a zero rate', () => {
    expect(secondsUntilAvailable(state(0n, 100n, 40n), 41n)).toBeUndefined();
    expect(secondsUntilAvailable(state(0n, 0n, 0n), 1n)).toBeUndefined();
  });

  test('integer arithmetic stays exact above 2^53', () => {
    const rate = 578703703703703703n;
    const globalLimit = 50_000n * 10n ** 18n;
    expect(secondsUntilAvailable(state(rate, globalLimit, 0n), globalLimit)).toBe(86_401n);
    expect(secondsUntilAvailable(state(rate, globalLimit, 0n), 86_400n * rate)).toBe(86_400n);
    expect(secondsUntilAvailable(state(rate, globalLimit, 0n), 86_400n * rate + 1n)).toBe(86_401n);
  });

  test.each([
    ['rate', state(-1n, 100n, 0n), 1n],
    ['globalLimit', state(1n, -1n, 0n), 1n],
    ['available', state(1n, 100n, -1n), 1n],
    ['amount', state(1n, 100n, 0n), -1n],
  ])('refuses a negative %s', (name, caps, amount) => {
    expect(() => secondsUntilAvailable(caps, amount)).toThrow(
      new RangeError(`secondsUntilAvailable: ${name} -1 is negative`),
    );
  });

  test('refuses available above the global limit', () => {
    expect(() => secondsUntilAvailable(state(1n, 100n, 101n), 1n)).toThrow(RangeError);
  });

  test('refuses a value that is not a bigint', () => {
    const numbers = { rate: 3, globalLimit: 100, available: 10 } as unknown as CapsState;
    expect(() => secondsUntilAvailable(numbers, 20n)).toThrow(
      new TypeError('secondsUntilAvailable: rate is not a bigint'),
    );
    expect(() => secondsUntilAvailable(state(3n, 100n, 10n), 20 as unknown as bigint)).toThrow(TypeError);
  });
});
