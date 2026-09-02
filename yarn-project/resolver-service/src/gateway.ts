// CCIP http service that is exposed by the ResolverService
import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import {
  encodeDepositIntentData,
  getUser,
  predictSIPA,
  readDepositSIPAImplementation,
  readLatestResolver,
  readUserAddress,
} from '@oxide/l1-contracts';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { computeSharedSecretSalt, deriveRecoveryAddress } from '@oxide/resolver-lib/resolution.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';
import { generateResolutionProof } from '@oxide/resolver-proof';
import { addressKey } from '@oxide/watcher-lib/address-key';

import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import {
  type Address,
  type Hex,
  type PublicClient,
  bytesToHex,
  decodeFunctionData,
  encodeAbiParameters,
  getAbiItem,
  keccak256,
  parseAbi,
  parseAbiParameters,
  zeroAddress,
} from 'viem';

import type { ProxyKind, ResolverConfig } from './config.js';
import { dayFromTimestamp } from './day.js';
import type { ProofJobQueue } from './proof_job_queue.js';
import type { RateLimiter } from './rate_limiter.js';
import { type NameRegistration, readRegistration } from './registry_reads.js';
import { contextHash } from './resolution_context.js';
import { type ResolutionRecord, type ResolverStore, isWatcherReady } from './resolver_store.js';
import type { ResolveOutcome, ResolverTelemetry } from './resolver_telemetry.js';
import { sendJson } from './send_json.js';

const ADDR_RESOLVER_ABI = parseAbi(['function addr(bytes32 node) view returns (address)']);
// Minimal `resolve(bytes,bytes)` fragment — recovers the wrapped `addr(node)` call the sender forwarded.
const RESOLVE_ABI = parseAbi(['function resolve(bytes name, bytes data) view returns (bytes)']);

/**
 * What issuing one resolution needs. The gateway and the prover both hold these, so one code path proves whether the
 * proof is served now or cached for later.
 */
export type ResolutionDeps = {
  config: ResolverConfig;
  store: ResolverStore;
  publicClient: PublicClient;
  telemetry?: ResolverTelemetry;
  /** The deposit SIPA implementation the SIPAFactory clones. Deployment-constant; read once and memoized here. */
  depositSIPAImplementation?: Address;
  /** Proving core; injectable so gateway and prover tests can stub it. Defaults to {@link issueResolution}. */
  issue?: IssueResolution;
};

/** The signature {@link issueResolution} has, so a caller can hold a stub with the same contract. */
export type IssueResolution = (
  deps: ResolutionDeps,
  registration: NameRegistration,
  day: number,
) => Promise<{ record: Omit<ResolutionRecord, 'sipaState'>; response: Hex }>;

/** What a completed resolve returns: the encoded response, and where it came from. */
export type ResolveResult = {
  response: Hex;
  outcome: Extract<ResolveOutcome, 'success' | 'cache_hit' | 'cache_miss'>;
};

export type GatewayDeps = ResolutionDeps & {
  rateLimiter: RateLimiter;
  log: ReturnType<typeof createLogger>;
  /** Resolution core; injectable so gateway tests can stub the proving path. */
  resolve: (deps: GatewayDeps, nameHash: Hex) => Promise<ResolveResult>;
  /**
   * Senders confirmed to be registry-blessed Resolver modules. Every user record's `resolver` is stamped from
   * `latestResolver`, so the reachable set is owner-blessed and only ever grows; a positive result is cached for
   * the life of the instance. Misses re-check the chain (and sit behind the rate limiter, so unknown-sender spam
   * cannot farm RPC calls).
   */
  knownSenders: Set<string>;
  now: () => Date;
  /** Absent when no queue is configured: the cache is then off and every resolve proves inline, as before. */
  proofJobQueue?: ProofJobQueue;
  /**
   * When true, flush metrics before the HTTP response (Lambda gateway mode). AWS may freeze the process as soon as
   * the response is sent, so a later flush may not run. Leave false for long-lived `all` mode, which exports on a timer.
   */
  flushAfterEachRequest: boolean;
};

/** Reads and memoizes the deployment-constant deposit SIPA implementation the resolution SIPA commits to. */
async function depositImplementation(deps: ResolutionDeps): Promise<Address> {
  return (deps.depositSIPAImplementation ??= await readDepositSIPAImplementation(
    deps.publicClient,
    deps.config.sipaFactoryAddress.toString(),
  ));
}

export class GatewayError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Wraps proof or store failures so {@link classifyResolveError} can map them to a metric outcome. */
export class ResolveStageError extends Error {
  constructor(
    readonly stage: 'proof' | 'store',
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

/** Maps errors to the fixed {@link ResolveOutcome} values recorded in metrics. */
export function classifyResolveError(err: unknown): ResolveOutcome {
  if (err instanceof GatewayError) {
    if (err.status === 429) {
      return 'rate_limited';
    }
    if (err.message === 'rate limiter unavailable') {
      return 'limiter_unavailable';
    }
    if (err.message === 'watcher unavailable') {
      return 'watcher_unavailable';
    }
    if (err.status < 500) {
      return 'invalid_request';
    }
  }
  const message = err instanceof Error ? err.message : String(err);
  if (message.startsWith('name not registered')) {
    return 'unknown_name';
  }
  if (message.startsWith('nonce space exhausted') || message.includes('nonce out of range')) {
    return 'nonce_exhausted';
  }
  if (err instanceof ResolveStageError) {
    return err.stage === 'proof' ? 'proof_error' : 'store_error';
  }
  return 'internal_error';
}

// Candidate tokens: any whitespace-delimited token that mentions infura — deliberately coarse so no key format,
// subdomain, path, or query-param variant slips through. The replace callback keeps non-URL prose.
const INFURA_TOKEN_RE = /\S*infura\S*/gi;

/**
 * Redacts anything that looks like an Infura URL from a message before it goes into a client-visible error body. A
 * viem transport error formats the full RPC URL, key included, and viem's own sanitizer (wevm/viem#4564) strips only
 * basic-auth credentials, not path-embedded keys. Only URL-shaped tokens (containing a path separator) are redacted;
 * prose that merely says "infura" stays, so client errors remain specific enough for users to report. The key is the
 * only leakable secret the resolver holds, so this redaction only targets Infura URLs.
 */
export function redactInfuraKeys(message: string): string {
  return message.replace(INFURA_TOKEN_RE, token => (token.includes('/') ? '<infura-url>' : token));
}

/** Recovers the queried `nameHash` from a CCIP `resolve(name, addr(node))` calldata blob. */
export function decodeNameHash(callData: Hex): Hex {
  const { args } = decodeFunctionData({ abi: RESOLVE_ABI, data: callData });
  const inner = args[1] as Hex;
  const decoded = decodeFunctionData({ abi: ADDR_RESOLVER_ABI, data: inner });
  return decoded.args[0] as Hex;
}

/**
 * Core resolution work for one `(registration, day)`: fresh nonce → derivations → resolution proof. Returns the
 * record and the ABI-encoded `(bytes proof, bytes32[] publicInputs, address expectedSIPA)` the SIPAResolver's
 * `resolveWithProof` consumes. It persists nothing: the caller decides whether the resolution becomes a watched
 * record now (a resolve) or a dormant cache row that is activated when it is served (the prover).
 *
 * @dev `expectedSIPA` is the address persisted for the deposit watcher; the SIPAResolver reverts if its own
 * derivation disagrees, so registry updates between resolution and redemption cannot send funds to an unwatched
 * address.
 */
export async function issueResolution(
  deps: ResolutionDeps,
  registration: NameRegistration,
  day: number,
): Promise<{ record: Omit<ResolutionRecord, 'sipaState'>; response: Hex }> {
  const { config, store, publicClient } = deps;
  const { userAddress, user, resolverOperator } = registration;

  const nonce = await store.nextNonce(userAddress, day).catch(err => {
    throw new ResolveStageError('store', err);
  });

  const userPublicKey = new Secp256k1Point(user.publicKey.x, user.publicKey.y);
  const userL2Address = AztecAddress.fromStringUnsafe(user.l2Address);
  const sharedSecretSalt = computeSharedSecretSalt(userPublicKey, config.resolverPrivateKey, day, nonce);
  const recipientCommitment = bytesToHex(
    (await computeRecipientCommitment(sharedSecretSalt, userL2Address)).toBuffer(),
  );
  const recoveryAddress = deriveRecoveryAddress(userPublicKey, sharedSecretSalt);

  // The deposit intent is the recipient commitment alone; the SIPA address commits to its keccak, not the raw word.
  const intentHash = keccak256(encodeDepositIntentData(recipientCommitment));
  const proofStart = performance.now();
  const proofPromise = generateResolutionProof(
    {
      day,
      nonce,
      userPublicKey,
      resolverPublicKey: config.resolverPublicKey,
      userL2Address,
      resolverPrivateKey: config.resolverPrivateKey,
    },
    { threads: config.proverThreads, acvmBinaryPath: config.acvmBinaryPath },
  ).then(
    result => {
      deps.telemetry?.proofGenerated((performance.now() - proofStart) / 1000);
      return result;
    },
    err => {
      throw new ResolveStageError('proof', err);
    },
  );
  const [{ proof, publicInputs }, sipa] = await Promise.all([
    proofPromise,
    depositImplementation(deps).then(implementation =>
      predictSIPA(
        publicClient,
        config.sipaFactoryAddress.toString(),
        implementation,
        intentHash,
        recoveryAddress.toString(),
        user.rollupVersion,
        resolverOperator.oxidePortal,
        resolverOperator.depositFeeStore,
        true, // CCIP resolutions always produce resweepable SIPAs.
      ),
    ),
  ]);

  return {
    record: {
      recipientCommitment,
      sharedSecretSalt: bytesToHex(sharedSecretSalt.toBuffer()),
      recoveryAddress,
      recipientL2Address: user.l2Address,
      rollupVersion: user.rollupVersion,
      depositPool: EthAddress.fromString(resolverOperator.oxidePortal),
      depositFeeStore: EthAddress.fromString(resolverOperator.depositFeeStore),
      sipa: EthAddress.fromString(sipa),
      day,
      nonce,
    },
    response: encodeAbiParameters(parseAbiParameters('bytes,bytes32[],address'), [
      bytesToHex(proof),
      publicInputs,
      sipa,
    ]),
  };
}

/**
 * One CCIP resolve: read the registry and the chain tip, then serve a pre-issued proof when the cache holds one for
 * this `(user, day, context)`, else prove inline as before.
 *
 * A hit activates the dormant row inside `popCachedProof`, so a served SIPA is always a watched resolution, and then
 * posts a job to refill the emptied slot. A miss — an empty cache, a registry change since the row was made, or no
 * queue configured at all — costs exactly what a resolve cost before this cache existed.
 */
export async function computeResolveResponse(deps: GatewayDeps, nameHash: Hex): Promise<ResolveResult> {
  const { config, store, publicClient } = deps;

  // TODO(OX-988): Cache both reads with short TTLs so resolves don't hit the L1 RPC per request. See
  // https://linear.app/aztec-labs/issue/OX-988
  const [registration, block] = await Promise.all([
    readRegistration(publicClient, config.accountRegistryAddress.toString(), nameHash),
    publicClient.getBlock(),
  ]);
  const day = dayFromTimestamp(block.timestamp);

  if (deps.proofJobQueue) {
    const cached = await store.popCachedProof(registration.userAddress, day, contextHash(registration)).catch(err => {
      throw new ResolveStageError('store', err);
    });
    if (cached !== undefined) {
      deps.log.info(`served a cached resolution for ${nameHash} (day ${day})`);
      // Refill the slot this pop emptied. Posting never throws, so a queue outage only costs the next resolve a proof.
      await deps.proofJobQueue.post(registration.userAddress);
      return { response: cached, outcome: 'cache_hit' };
    }
  }

  const { record, response } = await (deps.issue ?? issueResolution)(deps, registration, day);
  await store.putResolution(record).catch(err => {
    throw new ResolveStageError('store', err);
  });

  deps.log.info(`resolved ${nameHash} → sipa ${record.sipa} (day ${day}, nonce ${record.nonce})`);
  return { response, outcome: deps.proofJobQueue ? 'cache_miss' : 'success' };
}

/**
 * The address the rate limiter buckets by. What is authoritative depends on the ingress:
 *   - `apigw`     → last X-Forwarded-For entry, the one API Gateway appended (earlier entries are client-forgeable)
 *   - `cloudfront`→ CloudFront-Viewer-Address, which CloudFront sets itself and strips any client-supplied version
 *                   of. XFF is now a two-hop chain and its last entry is only API Gateway's view of the CloudFront
 *                   edge, so trusting it would collapse every viewer under one POP into one bucket
 *   - `none`      → socket peer address; every forwarded-for header is ignored as client-controlled
 * A missing header falls back to the socket address (never to a spoofable entry, never to `unknown`-except-as-a-last-
 * resort).
 */
function clientIp(req: IncomingMessage, proxyKind: ProxyKind): string {
  if (proxyKind === 'cloudfront') {
    const raw = req.headers['cloudfront-viewer-address'];
    const header = Array.isArray(raw) ? raw[raw.length - 1] : raw;
    if (typeof header === 'string' && header.length > 0) {
      // Shape: "<ipv4>:<port>" or "[<ipv6>]:<port>". Strip the trailing `:port` and any brackets.
      return header.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    }
    return req.socket.remoteAddress ?? 'unknown';
  }
  if (proxyKind === 'apigw') {
    const forwarded = req.headers['x-forwarded-for'];
    const header = Array.isArray(forwarded) ? forwarded[forwarded.length - 1] : forwarded;
    if (typeof header === 'string') {
      const entries = header
        .split(',')
        .map(e => e.trim())
        .filter(e => e.length > 0);
      if (entries.length > 0) {
        return entries[entries.length - 1];
      }
    }
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/**
 * Parses `{sender}` / `{data}` out of an EIP-3668 GET (`/{sender}/{data}.json`) or POST body.
 *
 * TODO(GK-740): For prod replace this hand-rolled parsing with a standard framework with more validation, e.g. Express
 * + body-parser. See https://linear.app/aztec-labs/issue/GK-740
 */
export async function parseRequest(req: IncomingMessage): Promise<{ sender: Hex; data: Hex }> {
  if (req.method === 'GET') {
    const segments = (req.url ?? '').split('/').filter(s => s.length > 0);
    if (segments.length !== 2) {
      throw new GatewayError(400, 'expected /{sender}/{data}.json');
    }
    return { sender: segments[0] as Hex, data: segments[1].replace(/\.json$/, '') as Hex };
  }
  if (req.method === 'POST') {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof body.sender !== 'string' || typeof body.data !== 'string') {
      throw new GatewayError(400, 'expected JSON {sender, data}');
    }
    return { sender: body.sender as Hex, data: body.data as Hex };
  }
  throw new GatewayError(405, 'method not allowed');
}

/** Spends one rate-limit token. Limiter errors are 503, not 429 — no limit was exceeded, the check was unavailable. */
async function checkRateLimit(deps: GatewayDeps, ip: string, nameHash: Hex): Promise<void> {
  let allowed: boolean;
  try {
    allowed = await deps.rateLimiter.allow(ip, nameHash);
  } catch (err) {
    deps.log.error(`rate limiter check failed: ${(err as Error).message}`);
    // Fail closed: an unreachable limiter must never become a bypass.
    throw new GatewayError(503, 'rate limiter unavailable');
  }
  if (!allowed) {
    throw new GatewayError(429, 'rate limit exceeded');
  }
}

/**
 * Accepts the registry's `latestResolver` or the module stamped on the record of the name being resolved, so a
 * module swap never strands anyone: ENS points fresh lookups at the latest module while records still pinned to an
 * older module keep resolving through it. Records are only ever stamped from `latestResolver`, so the reachable
 * set of senders is owner-blessed; a miss costs at most three `eth_call`s.
 */
async function checkSender(deps: GatewayDeps, sender: Hex, nameHash: Hex): Promise<void> {
  const key = addressKey(sender);
  if (deps.knownSenders.has(key)) {
    return;
  }
  let listed: boolean;
  try {
    const registry = deps.config.accountRegistryAddress.toString();
    listed = addressKey(await readLatestResolver(deps.publicClient, registry)) === key;
    if (!listed) {
      const userAddress = await readUserAddress(deps.publicClient, registry, nameHash);
      listed =
        userAddress !== zeroAddress &&
        addressKey((await getUser(deps.publicClient, registry, userAddress)).resolver) === key;
    }
  } catch (err) {
    deps.log.error(`sender membership check failed: ${(err as Error).message}`);
    // Fail closed: an unreachable registry must never become a sender-check bypass.
    throw new GatewayError(503, 'sender check unavailable');
  }
  if (!listed) {
    throw new GatewayError(400, `unexpected sender ${sender}`);
  }
  deps.knownSenders.add(key);
}

async function checkWatcherReady(deps: GatewayDeps): Promise<void> {
  const heartbeat = await deps.store.getWatcherHeartbeat();
  if (!isWatcherReady(heartbeat, deps.config.pollIntervalMs, deps.now())) {
    throw new GatewayError(503, 'watcher unavailable');
  }
}

async function handle(deps: GatewayDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method === 'GET' && req.url === '/health') {
    return sendJson(res, 200, { status: 'ok' });
  }
  const startedAt = performance.now();
  let status: number;
  let body: unknown;
  let outcome: ResolveOutcome;
  try {
    const { sender, data } = await parseRequest(req);
    const nameHash = decodeNameHash(data);
    // Throttle per (IP, name): one IP gets a bounded number of resolves for any single name. Runs before the
    // sender check so the check's cache-miss RPC read is rate-limited too.
    await checkRateLimit(deps, clientIp(req, deps.config.proxyKind), nameHash);
    await checkSender(deps, sender, nameHash);
    await checkWatcherReady(deps);
    const resolved = await deps.resolve(deps, nameHash);
    status = 200;
    body = { data: resolved.response };
    outcome = resolved.outcome;
  } catch (err) {
    status = err instanceof GatewayError ? err.status : 500;
    outcome = classifyResolveError(err);
    if (status >= 500) {
      deps.log.error(`gateway error: ${(err as Error).message}`);
    }
    body = { message: redactInfuraKeys((err as Error).message) };
  }
  deps.telemetry?.resolveCompleted(outcome, (performance.now() - startedAt) / 1000);
  // Flush here, before the response. After sendJson the Lambda can freeze and a later flush would be lost.
  if (deps.flushAfterEachRequest) {
    await deps.telemetry?.flushBounded();
  }
  sendJson(res, status, body);
}

export type RunningGateway = {
  server: Server;
  port: number;
  close: () => Promise<void>;
};

/** Builds the gateway deps and starts the HTTP listener. */
export async function startGateway(
  config: ResolverConfig,
  store: ResolverStore,
  rateLimiter: RateLimiter,
  publicClient: PublicClient,
  overrides: Partial<
    Pick<GatewayDeps, 'resolve' | 'now' | 'telemetry' | 'flushAfterEachRequest' | 'proofJobQueue'>
  > = {},
): Promise<RunningGateway> {
  const log = createLogger('oxide:resolver:gateway');
  // Assert the `resolve` selector exists in the bound ABI so a stale build fails loudly here, not per-request.
  getAbiItem({ abi: RESOLVE_ABI, name: 'resolve' });
  const deps: GatewayDeps = {
    config,
    store,
    publicClient,
    rateLimiter,
    log,
    resolve: computeResolveResponse,
    knownSenders: new Set<string>(),
    now: () => new Date(),
    // True only for Lambda. `all` mode exports on a timer and must not wait on a flush per request.
    flushAfterEachRequest: config.mode === 'gateway',
    ...overrides,
  };

  const server = createServer((req, res) => {
    void handle(deps, req, res).catch(err => {
      log.error(`gateway error: ${(err as Error).message}`);
      try {
        sendJson(res, 500, { message: redactInfuraKeys((err as Error).message) });
      } catch {
        // response already sent
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.httpPort, config.httpHost, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : config.httpPort;
  log.info(`gateway listening on http://${config.httpHost}:${port}`);

  return {
    server,
    port,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  };
}
