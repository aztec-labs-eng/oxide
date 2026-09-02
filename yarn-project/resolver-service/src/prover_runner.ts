import { createLogger } from '@aztec/foundation/log';

import { type Server, createServer } from 'node:http';
import { type Address, type PublicClient, createPublicClient, getAddress, http, isAddress } from 'viem';

import type { ResolverConfig } from './config.js';
import { createStore } from './create_store.js';
import { dayFromTimestamp } from './day.js';
import { type ResolutionDeps, issueResolution } from './gateway.js';
import type { ProofJob } from './proof_job_queue.js';
import { readRegistrationByUser } from './registry_reads.js';
import { contextHash } from './resolution_context.js';
import { CACHED_PROOF_SLOTS_PER_DAY, type CachedProofKey, type ResolverStore } from './resolver_store.js';
import type { ProofJobOutcome, ResolverTelemetry } from './resolver_telemetry.js';
import { sendJson } from './send_json.js';

export type ProverDeps = ResolutionDeps & {
  log: ReturnType<typeof createLogger>;
};

/**
 * Fills the cache slots one user needs: the current day and the next one. A next-day row made today is valid all of
 * tomorrow and becomes the current-day row at midnight, so nothing is rebuilt at the day boundary.
 *
 * Users the registry does not know, and users another operator serves, are skipped: this operator's key cannot make
 * a proof anyone would accept for them. Every slot is claimed before it is proved, so duplicate deliveries and
 * overlapping triggers cost one store round trip instead of one proof.
 */
export async function runProofJob(deps: ProverDeps, userAddress: Address): Promise<ProofJobOutcome> {
  const { config, store, publicClient, log } = deps;
  const registration = await readRegistrationByUser(
    publicClient,
    config.accountRegistryAddress.toString(),
    userAddress,
  );
  if (!registration) {
    log.info(`proof job for ${userAddress} skipped: no registry record`);
    return 'skipped';
  }
  const operatorKey = registration.resolverOperator.publicKey;
  if (operatorKey.x !== config.resolverPublicKey.x || operatorKey.y !== config.resolverPublicKey.y) {
    log.info(`proof job for ${userAddress} skipped: another operator serves this user`);
    return 'skipped';
  }

  const block = await publicClient.getBlock();
  const today = dayFromTimestamp(block.timestamp);
  const context = contextHash(registration);

  let filled = 0;
  for (const day of [today, today + 1]) {
    for (let slot = 0; slot < CACHED_PROOF_SLOTS_PER_DAY; slot++) {
      const key: CachedProofKey = { userAddress, day, contextHash: context, slot };
      if (!(await store.claimCachedProofSlot(key))) {
        continue;
      }
      const { record, response } = await (deps.issue ?? issueResolution)(deps, registration, day);
      // A false fill means the claim was reclaimed mid-proof and another prover owns the slot; this proof is dropped.
      if (!(await store.fillCachedProof(key, record.nonce, record, response))) {
        log.warn(`dropped a proof for ${userAddress} (day ${day}, slot ${slot}): the claim was reclaimed`);
        continue;
      }
      log.info(`cached a resolution for ${userAddress} (day ${day}, slot ${slot}, nonce ${record.nonce})`);
      filled++;
    }
  }
  return filled > 0 ? 'filled' : 'skipped';
}

/**
 * Reads the user address out of one SQS record body. Throws on anything else, so a malformed job is visible.
 *
 * The address is checksummed: cache rows are keyed by the address as a string, and the gateway pops with what the
 * registry returned, which is checksummed. A hand-posted lowercase job would otherwise fill rows nothing pops.
 */
export function parseProofJob(body: string): Address {
  const job = JSON.parse(body) as Partial<ProofJob>;
  if (typeof job.userAddress !== 'string' || !isAddress(job.userAddress, { strict: false })) {
    throw new Error('proof job must be {"userAddress": "0x..."}');
  }
  return getAddress(job.userAddress);
}

type SqsEvent = { Records?: { body: string }[] };

async function readBody(req: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Prover-mode listener. The image runs the Lambda Web Adapter, which POSTs a non-HTTP event to its pass-through
 * path, so an SQS delivery arrives here as `POST /events` with the raw event as the body. `/health` answers the
 * adapter's readiness check.
 *
 * A failed job answers 5xx so the delivery is retried and, after the queue's receive limit, lands in the dead-letter
 * queue rather than disappearing.
 */
export async function startProver(
  deps: ProverDeps,
  host: string,
  port: number,
  telemetry?: ResolverTelemetry,
): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void (async () => {
      if (req.method === 'GET' && req.url === '/health') {
        return sendJson(res, 200, { status: 'ok' });
      }
      if (req.method !== 'POST' || req.url !== '/events') {
        return sendJson(res, 404, { message: 'not found' });
      }
      let outcome: ProofJobOutcome = 'failed';
      try {
        const event = JSON.parse(await readBody(req)) as SqsEvent;
        // One record per call: the event source mapping uses batch size 1, so a failure retries one job.
        const records = event.Records ?? [];
        for (const record of records) {
          outcome = await runProofJob(deps, parseProofJob(record.body));
          telemetry?.proofJobCompleted(outcome);
        }
        if (records.length === 0) {
          deps.log.warn('proof job event carried no records');
        }
        await telemetry?.flushBounded();
        sendJson(res, 200, { status: 'ok' });
      } catch (err) {
        deps.log.error(`proof job failed: ${(err as Error).message}`);
        telemetry?.proofJobCompleted('failed');
        await telemetry?.flushBounded();
        sendJson(res, 500, { message: 'proof job failed' });
      }
    })().catch(err => {
      deps.log.error(`prover error: ${(err as Error).message}`);
      if (!res.headersSent) {
        sendJson(res, 500, { message: 'prover error' });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;
  deps.log.info(`prover listening on http://${host}:${boundPort}`);
  return {
    server,
    port: boundPort,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  };
}

export type RunningProverService = {
  port: number;
  stop: () => Promise<void>;
};

/**
 * Prover-mode entry: the SQS-fed filler of the proof cache, and nothing else. Its own dynamically-imported module so
 * prover cold starts never load the gateway's limiter or the watcher/broadcaster stack.
 */
export async function runProver(config: ResolverConfig, telemetry?: ResolverTelemetry): Promise<RunningProverService> {
  const log = createLogger('oxide:resolver:prover');
  const store: ResolverStore = await createStore(config);
  const publicClient: PublicClient = createPublicClient({ transport: http(config.l1RpcUrl) });
  const listener = await startProver(
    { config, store, publicClient, telemetry, log },
    config.httpHost,
    config.httpPort,
    telemetry,
  );
  return {
    port: listener.port,
    stop: async () => {
      await listener.close();
      await store.close();
    },
  };
}
