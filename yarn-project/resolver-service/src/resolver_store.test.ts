import { MAX_NONCE } from '@oxide/resolver-lib/resolution.js';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type { Hex } from 'viem';

import { ResolverStore } from './resolver_store.js';

const USER = '0x00000000000000000000000000000000000000000000000000000000000a11ce' as Hex;

describe('ResolverStore nonces', () => {
  let store: ResolverStore;

  beforeEach(async () => {
    store = await ResolverStore.openEphemeral();
  });
  afterEach(async () => {
    await store.close();
  });

  it('hands out sequential nonces starting at 0', async () => {
    expect(await store.nextNonce(USER, 100)).toBe(0);
    expect(await store.nextNonce(USER, 100)).toBe(1);
    expect(await store.nextNonce(USER, 100)).toBe(2);
  });

  it('nonces are namespaced per (user, day)', async () => {
    expect(await store.nextNonce(USER, 100)).toBe(0);
    expect(await store.nextNonce(USER, 101)).toBe(0);
    expect(await store.nextNonce(USER, 100)).toBe(1);
  });

  // Without per-key serialization, concurrent read-modify-writes would reuse a nonce. Firing 50 at once must still
  // yield a gapless 0..49, proving each call saw the prior write.
  it('concurrent allocations never collide', async () => {
    const results = await Promise.all(Array.from({ length: 50 }, () => store.nextNonce(USER, 7)));
    expect(new Set(results).size).toBe(50);
    expect([...results].sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i));
  });

  it('throws once the nonce space is exhausted', async () => {
    await store.nonces.set(`${USER}:9`, MAX_NONCE);
    await expect(store.nextNonce(USER, 9)).rejects.toThrow('nonce space exhausted');
  });
});
