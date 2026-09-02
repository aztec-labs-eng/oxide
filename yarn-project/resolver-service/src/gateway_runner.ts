import { createLogger } from '@aztec/foundation/log';

import { createPublicClient, http } from 'viem';

import type { ResolverConfig } from './config.js';
import { createStore } from './create_store.js';
import { type RunningGateway, startGateway } from './gateway.js';
import { SqsProofJobQueue } from './proof_job_queue.js';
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

export async function runGateway(
  config: ResolverConfig,
  telemetry?: ResolverTelemetry,
): Promise<RunningGatewayService> {
  if (!config.redisUrl) {
    throw new Error('gateway mode requires a shared rate-limiter store');
  }
  const store = await createStore(config);
  const rateLimiter = new RedisRateLimiter(config.requestsPerHour, config.redisUrl);
  const publicClient = createPublicClient({ transport: http(config.l1RpcUrl) });
  // No queue URL means no proof cache: every resolve proves inline, as it did before the cache existed.
  const proofJobQueue = config.proofJobQueueUrl
    ? await SqsProofJobQueue.open(config.proofJobQueueUrl, createLogger('oxide:resolver:proof-jobs'))
    : undefined;

  const gateway = await startGateway(config, store, rateLimiter, publicClient, { telemetry, proofJobQueue });
  return {
    gateway,
    stop: async () => {
      await gateway.close();
      rateLimiter.close();
      await store.close();
    },
  };
}
