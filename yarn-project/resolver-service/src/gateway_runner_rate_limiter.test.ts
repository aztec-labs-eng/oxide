import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import type { ResolverConfig } from './config.js';

// These cases must reach the rate limiter, so the store and the listener are both replaced. gateway_runner.test.ts
// keeps the real store as its "never reached" canary, so the two sets need separate module registries.
const order: string[] = [];
let warmUpResult: () => Promise<void> = () => Promise.resolve();

jest.unstable_mockModule('./create_store.js', () => ({
  createStore: () => Promise.resolve({ close: () => Promise.resolve() }),
}));

jest.unstable_mockModule('./redis_rate_limiter.js', () => ({
  RedisRateLimiter: class {
    warmUp() {
      order.push('warmUp');
      return warmUpResult();
    }
    close() {
      order.push('close');
    }
  },
}));

jest.unstable_mockModule('./gateway.js', () => ({
  startGateway: () => {
    order.push('startGateway');
    return Promise.resolve({ close: () => Promise.resolve() });
  },
}));

const { runGateway } = await import('./gateway_runner.js');

function gatewayConfig(): ResolverConfig {
  return {
    mode: 'gateway',
    redisUrl: 'redis://127.0.0.1:1',
    requestsPerHour: 1,
    l1RpcUrl: 'http://127.0.0.1:1',
  } as ResolverConfig;
}

// The prover warm-up is covered in gateway_runner.test.ts. Stub both halves so these cases isolate the limiter.
const overrides = {
  warmProver: () => Promise.resolve(),
  generateResolutionProof: () => Promise.resolve({ proof: Buffer.alloc(0), publicInputs: [] }),
};

describe('runGateway rate-limiter warm-up', () => {
  const ORIGINAL_INIT_TYPE = process.env.AWS_LAMBDA_INITIALIZATION_TYPE;

  beforeEach(() => {
    order.length = 0;
    warmUpResult = () => Promise.resolve();
  });

  afterEach(() => {
    if (ORIGINAL_INIT_TYPE === undefined) {
      delete process.env.AWS_LAMBDA_INITIALIZATION_TYPE;
    } else {
      process.env.AWS_LAMBDA_INITIALIZATION_TYPE = ORIGINAL_INIT_TYPE;
    }
  });

  it('settles the limiter before it opens the listener on a provisioned-concurrency init', async () => {
    process.env.AWS_LAMBDA_INITIALIZATION_TYPE = 'provisioned-concurrency';
    await runGateway(gatewayConfig(), undefined, overrides);
    expect(order).toEqual(['warmUp', 'startGateway']);
  });

  it('skips the warm-up on an on-demand init', async () => {
    // An on-demand invoke waits out init anyway, so it gains nothing and must not pay the bound a second time.
    delete process.env.AWS_LAMBDA_INITIALIZATION_TYPE;
    await runGateway(gatewayConfig(), undefined, overrides);
    expect(order).toEqual(['startGateway']);
  });

  it('skips the warm-up for any other init type value', async () => {
    process.env.AWS_LAMBDA_INITIALIZATION_TYPE = 'on-demand';
    await runGateway(gatewayConfig(), undefined, overrides);
    expect(order).toEqual(['startGateway']);
  });

  it('still opens the listener when the warm-up rejects', async () => {
    // Warm-up is latency only. allow() still waits for readiness per request, so a failure must not stop serving.
    process.env.AWS_LAMBDA_INITIALIZATION_TYPE = 'provisioned-concurrency';
    warmUpResult = () => Promise.reject(new Error('rate limiter connect timed out'));
    await expect(runGateway(gatewayConfig(), undefined, overrides)).resolves.toBeDefined();
    expect(order).toEqual(['warmUp', 'startGateway']);
  });
});
