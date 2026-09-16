import { afterEach, describe, expect, it, jest } from '@jest/globals';

import type { ResolverConfig } from './config.js';

// These startup tests stop before the HTTP gateway opens.
jest.unstable_mockModule('./gateway.js', () => ({ startGateway: jest.fn() }));
const { runGateway } = await import('./gateway_runner.js');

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

describe('runGateway throwaway proof on provisioned-concurrency init', () => {
  const ORIGINAL_INIT_TYPE = process.env.AWS_LAMBDA_INITIALIZATION_TYPE;

  afterEach(() => {
    if (ORIGINAL_INIT_TYPE === undefined) {
      delete process.env.AWS_LAMBDA_INITIALIZATION_TYPE;
    } else {
      process.env.AWS_LAMBDA_INITIALIZATION_TYPE = ORIGINAL_INIT_TYPE;
    }
  });

  it('runs and discards a throwaway proof when the init type is provisioned-concurrency', async () => {
    process.env.AWS_LAMBDA_INITIALIZATION_TYPE = 'provisioned-concurrency';
    let called = false;
    await expect(
      runGateway(gatewayConfig(), undefined, {
        warmProver: () => Promise.resolve(),
        generateResolutionProof: () => {
          called = true;
          return Promise.resolve({ proof: Buffer.alloc(0), publicInputs: [] });
        },
      }),
    ).rejects.toThrow(STORE_UNREACHABLE_MESSAGE);
    expect(called).toBe(true);
  });

  it('skips the throwaway proof for on-demand (non provisioned-concurrency) init', async () => {
    delete process.env.AWS_LAMBDA_INITIALIZATION_TYPE;
    let called = false;
    await expect(
      runGateway(gatewayConfig(), undefined, {
        warmProver: () => Promise.resolve(),
        generateResolutionProof: () => {
          called = true;
          return Promise.resolve({ proof: Buffer.alloc(0), publicInputs: [] });
        },
      }),
    ).rejects.toThrow(STORE_UNREACHABLE_MESSAGE);
    expect(called).toBe(false);
  });

  it('skips the throwaway proof for any other init type value', async () => {
    process.env.AWS_LAMBDA_INITIALIZATION_TYPE = 'on-demand';
    let called = false;
    await expect(
      runGateway(gatewayConfig(), undefined, {
        warmProver: () => Promise.resolve(),
        generateResolutionProof: () => {
          called = true;
          return Promise.resolve({ proof: Buffer.alloc(0), publicInputs: [] });
        },
      }),
    ).rejects.toThrow(STORE_UNREACHABLE_MESSAGE);
    expect(called).toBe(false);
  });

  it('propagates a throwaway proof failure and never opens the listener', async () => {
    process.env.AWS_LAMBDA_INITIALIZATION_TYPE = 'provisioned-concurrency';
    const proofError = new Error('throwaway proof failed');
    await expect(
      runGateway(gatewayConfig(), undefined, {
        warmProver: () => Promise.resolve(),
        generateResolutionProof: () => Promise.reject(proofError),
      }),
    ).rejects.toBe(proofError);
  });
});
