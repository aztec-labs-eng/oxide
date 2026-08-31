// CCIP http service that is exposed by the ResolverService
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import {
  type ResolverOperatorArg,
  SipaIntent,
  encodeDepositIntentV2Data,
  predictSIPALocally,
  readResolver,
  readSIPAImplementation,
} from '@oxide/l1-contracts';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';
import type { G2Affine } from '@oxide/resolver-lib/bn254.js';
import type { ProofContext } from '@oxide/resolver-lib/dleq.js';
import {
  allocateNonce,
  dayKeyId,
  deploymentSalt,
  deriveDayKey,
  nonceTweak,
} from '@oxide/resolver-lib/resolution_index.js';
import {
  deriveResolutionV2,
  encodeResponseV2,
  proveResolutionV2,
} from '@oxide/resolver-lib/resolution_v2.js';
import { addressKey } from '@oxide/watcher-lib/address-key';

import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import {
  type Address,
  type Hex,
  type PublicClient,
  bytesToHex,
  decodeFunctionData,
  getAbiItem,
  hexToBytes,
  keccak256,
  parseAbi,
  toHex,
} from 'viem';

import type { ProxyKind, ResolverConfig } from './config.js';
import { dayFromTimestamp } from './day.js';
import type { RateLimiter } from './rate_limiter.js';
import { readRegistration } from './registry_reads.js';
import { type ResolverStore, isWatcherReady } from './resolver_store.js';
import type { ResolveOutcome, ResolverTelemetry } from './resolver_telemetry.js';
import { sendJson } from './send_json.js';

const ADDR_RESOLVER_ABI = parseAbi(['function addr(bytes32 node) view returns (address)']);
// Minimal `resolve(bytes,bytes)` fragment — recovers the wrapped `addr(node)` call the sender forwarded.
const RESOLVE_ABI = parseAbi(['function resolve(bytes name, bytes data) view returns (bytes)']);

export type GatewayDeps = {
  config: ResolverConfig;
  store: ResolverStore;
  publicClient: PublicClient;
  rateLimiter: RateLimiter;
  log: ReturnType<typeof createLogger>;
  /** Resolution core; injectable so gateway tests can stub the derivation path. */
  resolve: (deps: GatewayDeps, nameHash: Hex) => Promise<Hex>;
  now: () => Date;
  telemetry?: ResolverTelemetry;
  /**
   * When true, flush metrics before the HTTP response (Lambda gateway mode). AWS may freeze the process as soon as
   * the response is sent, so a later flush may not run. Leave false for long-lived `all` mode, which exports on a timer.
   */
  flushAfterEachRequest: boolean;
  /** v2 deposit-intent implementations by portal, memoized. One per portal, and the factory writes a portal's
   *  pointer once, so a memoized entry can never drift from what the on-chain resolver reads live. */
  depositSIPAV2Implementations?: Map<string, Address>;
  /** The L1 chain id the transcripts bind. Chain-constant; read once and memoized here. */
  chainId?: bigint;
};

/** The v2 deposit implementation serving `portal`, memoized. Zero means the portal has no v2 implementation
 *  blessed yet - predicting against it would hand the payer an address no sweep can reach. */
async function depositV2Implementation(deps: GatewayDeps, portal: Address): Promise<Address> {
  const cache = (deps.depositSIPAV2Implementations ??= new Map());
  const key = portal.toLowerCase();
  const cached = cache.get(key);
  if (cached) {
    return cached;
  }
  const implementation = await readSIPAImplementation(
    deps.publicClient,
    deps.config.sipaFactoryAddress.toString(),
    portal,
    SipaIntent.DepositV2,
  );
  if (/^0x0{40}$/i.test(implementation)) {
    throw new Error(`SIPAFactory has no v2 deposit implementation blessed for portal ${portal}`);
  }
  cache.set(key, implementation);
  return implementation;
}

async function chainId(deps: GatewayDeps): Promise<bigint> {
  return (deps.chainId ??= BigInt(await deps.publicClient.getChainId()));
}

/**
 * Fails the resolve when the registered operator pair (A1, A2) does not match the configured scalar `a`
 * (sipa_v2.md section 6.12): a response minted under a mismatched key can never verify on-chain, and serving it
 * would burn nonces for nothing.
 */
function requireRegisteredOperatorKeys(config: ResolverConfig, operator: ResolverOperatorArg): void {
  const { bn254KeyG1: a1, bn254KeyG2: a2 } = operator;
  const matches =
    a1.x === config.resolverKeyG1.x &&
    a1.y === config.resolverKeyG1.y &&
    a2.xRe === config.resolverKeyG2.x.c0 &&
    a2.xIm === config.resolverKeyG2.x.c1 &&
    a2.yRe === config.resolverKeyG2.y.c0 &&
    a2.yIm === config.resolverKeyG2.y.c1;
  if (!matches) {
    throw new Error('registered operator BN254 keys do not match the configured resolver scalar');
  }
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
 * Core CCIP work: name → fresh resolution index → SIPA v2 derivation and DLEQ proof (sipa_v2.md section 6.12),
 * persisted as a {@link ResolutionRecord}. Returns the 224-byte response the ResolverV2 module's `resolveWithProof`
 * consumes. Deterministic for a fixed `(a, counter)`: FF1 fixes the nonce and RFC 6979 fixes the DLEQ nonce.
 *
 * @dev `expectedSIPA` is the address persisted for the deposit watcher; the module reverts if its own derivation
 * disagrees, so registry updates between resolution and redemption cannot send funds to an unwatched address.
 */
export async function computeResolveResponse(deps: GatewayDeps, nameHash: Hex): Promise<Hex> {
  const { config, store, publicClient } = deps;

  // TODO(OX-988): Cache both reads with short TTLs so resolves don't hit the L1 RPC per request. See
  // https://linear.app/aztec-labs/issue/OX-988
  const [{ userAddress, user, resolverOperator }, block, chain] = await Promise.all([
    readRegistration(publicClient, config.nameRegistryAddress.toString(), nameHash),
    publicClient.getBlock(),
    chainId(deps),
  ]);
  requireRegisteredOperatorKeys(config, resolverOperator);

  // Section 6.5: derive the day key, then commit the counter before any response bytes exist. A committed counter
  // stays consumed if a later step fails, so a crash retry can never reuse a nonce.
  const day = dayFromTimestamp(block.timestamp);
  const registry = hexToBytes(config.nameRegistryAddress.toString() as Hex);
  const node = hexToBytes(nameHash);
  const dayKey = deriveDayKey(config.nonceMasterKey, deploymentSalt(chain, registry), day);
  const counter = await store.allocateNonceCounter(nameHash, day, bytesToHex(dayKeyId(dayKey))).catch(err => {
    throw new ResolveStageError('store', err);
  });
  const nonce = allocateNonce(dayKey, nonceTweak(node), counter);

  // Sections 6.6-6.9: index point, V = [a]P, shared secret, both scalars, and the DLEQ proof over the full context.
  const b2: G2Affine = {
    x: { c0: user.bn254Key.xRe, c1: user.bn254Key.xIm },
    y: { c0: user.bn254Key.yRe, c1: user.bn254Key.yIm },
  };
  const derivationStart = performance.now();
  const derivation = deriveResolutionV2({
    chainId: chain,
    registry,
    node,
    a: config.resolverBn254Secret,
    b2,
    day,
    nonce,
  });
  const userL2Address = AztecAddress.fromStringUnsafe(user.l2Address);
  const recipientCommitment = bytesToHex(
    (await computeRecipientCommitment(new Fr(derivation.commitmentScalar), userL2Address)).toBuffer(),
  );
  // The commitment scalar salts the recovery commitment too; the name owner is the account whose passkey recovers.
  const recoveryCommitment = deriveRecoveryCommitment(
    new Fr(derivation.commitmentScalar),
    EthAddress.fromString(userAddress),
  );

  // The SIPA commits to the keccak of the v2 intent data; `day` and `nonce` ride inside it, revealed at sweep.
  const intentHash = keccak256(encodeDepositIntentV2Data(recipientCommitment, day, nonce));
  // The pool's v2 implementation, not a module-wide one: #705 made the implementation what fixes a clone's pool.
  const implementation = await depositV2Implementation(deps, resolverOperator.oxidePortal);
  const sipa = predictSIPALocally(config.sipaFactoryAddress.toString() as Address, {
    implementation,
    intentHash,
    recoveryCommitment: recoveryCommitment.toString() as Hex,
    rollupVersion: user.rollupVersion,
    resweepable: true, // CCIP resolutions always produce resweepable SIPAs.
  });

  const ctx: ProofContext = {
    chainId: chain,
    registry,
    node,
    a1: derivation.a1,
    b2,
    p: derivation.p,
    v: derivation.v,
    day,
    nonce,
    expectedSipa: hexToBytes(sipa),
  };
  let proof;
  try {
    proof = proveResolutionV2(config.resolverBn254Secret, ctx, derivation);
  } catch (err) {
    throw new ResolveStageError('proof', err);
  }
  deps.telemetry?.proofGenerated((performance.now() - derivationStart) / 1000);

  await store
    .putResolution({
      recipientCommitment,
      commitmentScalar: toHex(derivation.commitmentScalar, { size: 32 }),
      recoveryCommitment: recoveryCommitment.toString(),
      recipientL2Address: user.l2Address,
      rollupVersion: user.rollupVersion,
      portal: EthAddress.fromString(resolverOperator.oxidePortal),
      sipa: EthAddress.fromString(sipa),
      day,
      nonce,
    })
    .catch(err => {
      throw new ResolveStageError('store', err);
    });

  deps.log.info(`resolved ${nameHash} → sipa ${sipa} (day ${day}, nonce ${nonce})`);
  return bytesToHex(encodeResponseV2(derivation.v, proof, day, nonce, hexToBytes(sipa)));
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

/** Accepts only the Resolver module this gateway answers for. `sender` is client-supplied, so this is a fail-fast
 *  check for a mismatched module, not a security control. */
function checkSender(deps: GatewayDeps, sender: Hex): void {
  if (addressKey(sender) !== addressKey(deps.config.resolverAddress.toString())) {
    throw new GatewayError(400, `unexpected sender ${sender}`);
  }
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
    checkSender(deps, sender);
    await checkWatcherReady(deps);
    const response = await deps.resolve(deps, nameHash);
    status = 200;
    body = { data: response };
    outcome = 'success';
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
  overrides: Partial<Pick<GatewayDeps, 'resolve' | 'now' | 'telemetry' | 'flushAfterEachRequest'>> = {},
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
