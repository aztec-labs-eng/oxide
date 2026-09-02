import { describe, expect, it } from '@jest/globals';

import type { ResolverConfig } from './config.js';
import { runGateway } from './gateway_runner.js';

// No dbUrl and no dataDir makes `createStore` reject fast with a distinct, recognizable message — a canary that
// proves the store (and therefore the listener) was never reached when warm-up fails first.
const STORE_UNREACHABLE_MESSAGE = 'nowhere to put the store';

function gatewayConfig(): ResolverConfig {
  return {
    mode: 'gateway',
    redisUrl: 'redis://127.0.0.1:1',
    requestsPerHour: 1,
    l1RpcUrl: 'http://127.0.0.1:1',
  } as ResolverConfig;
}

describe('runGateway prover warm-up', () => {
  it('rethrows and never opens the listener when warm-up rejects', async () => {
    const warmUpError = new Error('bb binary not found');
    await expect(
      runGateway(gatewayConfig(), undefined, { warmProver: () => Promise.reject(warmUpError) }),
    ).rejects.toBe(warmUpError);
  });

  it('proceeds to the store/listener once warm-up resolves', async () => {
    // With warm-up stubbed to resolve, the run reaches (and fails at) the store — not warm-up — proving warm-up runs
    // first and, on success, does not block the rest of boot.
    await expect(runGateway(gatewayConfig(), undefined, { warmProver: () => Promise.resolve() })).rejects.toThrow(
      STORE_UNREACHABLE_MESSAGE,
    );
  });
});
