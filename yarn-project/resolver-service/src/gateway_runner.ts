import { createLogger } from '@aztec/foundation/log';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import { secp256k1 } from '@oxide/resolver-lib/libsecp256k1.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';
import { generateResolutionProof, warmProver } from '@oxide/resolver-proof';
import type { ResolutionProofInput } from '@oxide/resolver-proof';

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
// platform. Covers prover init AND, on a provisioned-concurrency init, the throwaway proof below — both run before
// the listener opens.
const PROVER_WARM_UP_TIMEOUT_MS = 20_000;

// Fixed synthetic inputs for the provisioned-concurrency throwaway proof: same constants as
// resolver-proof/src/resolver_circuit/witness.test.ts's `inputMap`, so the warm-up path exercises the exact same
// circuit shape a real resolve does, with no real key material, no nonce allocation, and no chain read.
const THROWAWAY_RESOLVER_PRIVATE_KEY = Buffer.alloc(32, 7);
const THROWAWAY_USER_PRIVATE_KEY = Buffer.alloc(32, 9);
const THROWAWAY_PROOF_INPUT: ResolutionProofInput = {
  day: 20_000,
  nonce: 3,
  userPublicKey: Secp256k1Point.fromSec1(secp256k1.publicKeyCreate(THROWAWAY_USER_PRIVATE_KEY, false)),
  resolverPublicKey: Secp256k1Point.fromSec1(secp256k1.publicKeyCreate(THROWAWAY_RESOLVER_PRIVATE_KEY, false)),
  userL2Address: AztecAddress.fromStringUnsafe(`0x${'11'.repeat(32)}`),
  resolverPrivateKey: THROWAWAY_RESOLVER_PRIVATE_KEY,
};

async function warmUp(
  warm: typeof warmProver,
  proveThrowaway: typeof generateResolutionProof,
  config: ResolverConfig,
  logger: (msg: string) => void,
): Promise<void> {
  await warm({ threads: config.proverThreads, logger });
  // Only a provisioned-concurrency init runs the throwaway proof: an on-demand (spillover) cold start must not wait
  // behind a dummy proof it gains nothing from. Any other or missing AWS_LAMBDA_INITIALIZATION_TYPE skips it.
  if (process.env.AWS_LAMBDA_INITIALIZATION_TYPE === 'provisioned-concurrency') {
    logger('provisioned-concurrency init: running a throwaway resolution proof to warm the proving pipeline');
    await proveThrowaway(THROWAWAY_PROOF_INPUT, {
      threads: config.proverThreads,
      noirExecuteBinaryPath: config.noirExecuteBinaryPath,
    });
  }
}

function warmUpWithTimeout(
  warm: typeof warmProver,
  proveThrowaway: typeof generateResolutionProof,
  config: ResolverConfig,
  logger: (msg: string) => void,
) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`prover warm-up timed out after ${PROVER_WARM_UP_TIMEOUT_MS}ms`)),
      PROVER_WARM_UP_TIMEOUT_MS,
    );
    warmUp(warm, proveThrowaway, config, logger).then(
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
  overrides: { warmProver?: typeof warmProver; generateResolutionProof?: typeof generateResolutionProof } = {},
): Promise<RunningGatewayService> {
  if (!config.redisUrl) {
    throw new Error('gateway mode requires a shared rate-limiter store');
  }
  const log = createLogger('oxide:resolver:gateway-runner');

  // Fail closed, before the listener opens: a warm-up failure means the environment never serves, and Lambda
  // recycles it unserved instead of the platform timing out the health check mid-request.
  try {
    await warmUpWithTimeout(
      overrides.warmProver ?? warmProver,
      overrides.generateResolutionProof ?? generateResolutionProof,
      config,
      msg => log.info(msg),
    );
  } catch (err) {
    log.error(`prover warm-up failed: ${(err as Error).message}`);
    throw err;
  }

  const store = await createStore(config);
  const rateLimiter = new RedisRateLimiter(config.requestsPerHour, config.redisUrl);
  const publicClient = createPublicClient({ transport: http(config.l1RpcUrl) });

  // Prepare the connection during provisioned initialization. On-demand requests already wait for initialization.
  if (process.env.AWS_LAMBDA_INITIALIZATION_TYPE === 'provisioned-concurrency') {
    try {
      await rateLimiter.warmUp();
    } catch (err) {
      // Keep startup available. Each request still checks readiness, and the connection retries automatically.
      log.warn(`rate limiter warm-up failed, continuing: ${(err as Error).message}`);
    }
  }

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
