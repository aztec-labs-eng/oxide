import { createLogger } from '@aztec/foundation/log';

import { warmProver } from '@oxide/resolver-proof';

import { createPublicClient, http } from 'viem';

import type { ResolverConfig } from './config.js';
import { createStore } from './create_store.js';
import { type RunningGateway, startGateway } from './gateway.js';
import { RedisRateLimiter } from './redis_rate_limiter.js';
import type { ResolverTelemetry } from './resolver_telemetry.js';

/**
 * Gateway-mode entry: the stateless CCIP gateway on the shared SQL store + Redis limiter, and nothing else. Its own
 * dynamically-imported module so gateway cold starts never load the watcher/broadcaster/L2-client stack.
 */
export type RunningGatewayService = {
  gateway: RunningGateway;
  stop: () => Promise<void>;
};

// Below the 30 s function timeout that bounds a cold invoke, so the application controls the failure path, not the
// platform.
const PROVER_WARM_UP_TIMEOUT_MS = 20_000;

function warmProverWithTimeout(warm: typeof warmProver, threads: number | undefined, logger: (msg: string) => void) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`prover warm-up timed out after ${PROVER_WARM_UP_TIMEOUT_MS}ms`)),
      PROVER_WARM_UP_TIMEOUT_MS,
    );
    warm({ threads, logger }).then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      err => {
        clearTimeout(timer);
        reject(err as Error);
      },
    );
  });
}

export async function runGateway(
  config: ResolverConfig,
  telemetry?: ResolverTelemetry,
  overrides: { warmProver?: typeof warmProver } = {},
): Promise<RunningGatewayService> {
  if (!config.redisUrl) {
    throw new Error('gateway mode requires a shared rate-limiter store');
  }
  const log = createLogger('oxide:resolver:gateway-runner');

  // Fail closed, before the listener opens: a warm-up failure means the environment never serves, and Lambda
  // recycles it unserved instead of the platform timing out the health check mid-request.
  try {
    await warmProverWithTimeout(overrides.warmProver ?? warmProver, config.proverThreads, msg => log.info(msg));
  } catch (err) {
    log.error(`prover warm-up failed: ${(err as Error).message}`);
    throw err;
  }

  const store = await createStore(config);
  const rateLimiter = new RedisRateLimiter(config.requestsPerHour, config.redisUrl);
  const publicClient = createPublicClient({ transport: http(config.l1RpcUrl) });

  const gateway = await startGateway(config, store, rateLimiter, publicClient, { telemetry });
  return {
    gateway,
    stop: async () => {
      await gateway.close();
      rateLimiter.close();
      await store.close();
    },
  };
}
