// CCIP http service that is exposed by the ResolverService
import { createLogger } from '@aztec/foundation/log';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import { predictSIPA } from '@oxide/l1-contracts';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { computeSharedSecret, deriveRecoveryAddress } from '@oxide/resolver-lib/resolution.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';
import { generateResolutionProof } from '@oxide/resolver-proof';

import { randomBytes } from 'node:crypto';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import {
  type Address,
  type Hex,
  type PublicClient,
  bytesToHex,
  decodeFunctionData,
  encodeAbiParameters,
  getAbiItem,
  isAddressEqual,
  parseAbi,
  parseAbiParameters,
} from 'viem';

import type { ResolverConfig } from './config.js';
import { dayFromTimestamp } from './day.js';
import type { RateLimiter } from './rate_limiter.js';
import { readRegistration } from './registry_reads.js';
import type { ResolverStore } from './resolver_store.js';

const ADDR_RESOLVER_ABI = parseAbi(['function addr(bytes32 node) view returns (address)']);
// The two calldata shapes a resolution request arrives as: plain `resolve(name, data)` (single-step flow) and
// `resolveWithChallengeResult` (challenge flow — carries the client's unverified hash chain + gas readings).
const RESOLVE_ABI = parseAbi([
  'function resolve(bytes name, bytes data) view returns (bytes)',
  'function resolveWithChallengeResult(bytes name, bytes data, bytes32 hashedChallenge, uint256 gasAtEntry, uint256 gasAfterHashing) view returns (bytes)',
]);
// Calldata shape of the challenge step (`/challenge/...` route).
const GET_CHALLENGE_ABI = parseAbi(['function getChallenge(bytes name, bytes data) view returns (bytes32)']);

export type GatewayDeps = {
  config: ResolverConfig;
  store: ResolverStore;
  publicClient: PublicClient;
  rateLimiter: RateLimiter;
  log: ReturnType<typeof createLogger>;
};

class GatewayError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type ResolveRequest = {
  nameHash: Hex;
  /** Present when the client came through the challenge step. Telemetry only; never verified. */
  challengeResult?: { hashedChallenge: Hex; gasAtEntry: bigint; gasAfterHashing: bigint };
};

/** Recovers the queried `nameHash` (and any challenge telemetry) from a CCIP resolution calldata blob. */
function decodeResolveRequest(callData: Hex): ResolveRequest {
  const { functionName, args } = decodeFunctionData({ abi: RESOLVE_ABI, data: callData });
  const inner = args[1] as Hex;
  const decoded = decodeFunctionData({ abi: ADDR_RESOLVER_ABI, data: inner });
  const nameHash = decoded.args[0] as Hex;
  if (functionName === 'resolveWithChallengeResult') {
    return {
      nameHash,
      challengeResult: {
        hashedChallenge: args[2] as Hex,
        gasAtEntry: args[3] as bigint,
        gasAfterHashing: args[4] as bigint,
      },
    };
  }
  return { nameHash };
}

/** Recovers the queried `nameHash` from a CCIP `getChallenge(name, addr(node))` calldata blob. */
function decodeChallengeNameHash(callData: Hex): Hex {
  const { args } = decodeFunctionData({ abi: GET_CHALLENGE_ABI, data: callData });
  const decoded = decodeFunctionData({ abi: ADDR_RESOLVER_ABI, data: args[1] as Hex });
  return decoded.args[0] as Hex;
}

/**
 * Core CCIP work: name → fresh nonce → resolution proof, persisted as a {@link ResolutionRecord}.
 * Returns the ABI-encoded `(bytes proof, bytes32[] publicInputs, address expectedSIPA)` the AccountRegistry's
 * `resolveWithProof` consumes.
 *
 * @dev `expectedSIPA` is the address persisted for the deposit watcher; the AccountRegistry reverts if its own
 * derivation disagrees, so registry updates between resolution and redemption cannot send funds to an unwatched
 * address.
 */
export async function computeResolveResponse(deps: GatewayDeps, nameHash: Hex): Promise<Hex> {
  const { config, store, publicClient } = deps;

  const [{ userAddress, user, resolver }, block] = await Promise.all([
    readRegistration(publicClient, config.accountRegistryAddress, nameHash),
    publicClient.getBlock(),
  ]);

  const day = dayFromTimestamp(block.timestamp);
  const nonce = await store.nextNonce(userAddress, day);

  const userPublicKey = new Secp256k1Point(user.stealthPublicKey.x, user.stealthPublicKey.y);
  const userL2Address = AztecAddress.fromStringUnsafe(user.l2Address);
  const sharedSecret = computeSharedSecret(userPublicKey, config.resolverPrivateKey, day, nonce);
  const recipientCommitment = bytesToHex((await computeRecipientCommitment(sharedSecret, userL2Address)).toBuffer());
  const recoveryAddress = deriveRecoveryAddress(userPublicKey, sharedSecret).toString() as Address;

  // TODO(GK-740): Move proving behind a prover interface (e.g. a Lambda-backed prover) so it scales independently of
  // the gateway. See https://linear.app/aztec-labs/issue/GK-740
  const [{ proof, publicInputs }, sipa] = await Promise.all([
    generateResolutionProof({
      day,
      nonce,
      userPublicKey,
      resolverPublicKey: config.resolverPublicKey,
      userL2Address,
      resolverPrivateKey: config.resolverPrivateKey,
    }),
    predictSIPA(
      publicClient,
      config.accountRegistryAddress,
      recipientCommitment,
      recoveryAddress,
      user.rollupVersion,
      resolver.depositPool,
      resolver.depositFeeStore,
    ),
  ]);

  await store.putResolution({
    recipientCommitment,
    sharedSecret: bytesToHex(sharedSecret.toBuffer()),
    recoveryAddress,
    recipientL2Address: user.l2Address,
    rollupVersion: user.rollupVersion,
    depositPool: resolver.depositPool,
    depositFeeStore: resolver.depositFeeStore,
    sipa,
    day,
    nonce,
  });

  deps.log.info(`resolved ${nameHash} → sipa ${sipa} (day ${day}, nonce ${nonce})`);
  return encodeAbiParameters(parseAbiParameters('bytes,bytes32[],address'), [bytesToHex(proof), publicInputs, sipa]);
}

function clientIp(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/**
 * Parses `{sender}` / `{data}` out of an EIP-3668 GET (`/{sender}/{data}.json`, challenge variant
 * `/challenge/{sender}/{data}.json`) or POST body (`/` for resolution, `/challenge` for a challenge).
 *
 * TODO(GK-740): For prod replace this hand-rolled parsing with a standard framework with more validation, e.g. Express
 * + body-parser. See https://linear.app/aztec-labs/issue/GK-740
 */
async function parseRequest(req: IncomingMessage): Promise<{ sender: Hex; data: Hex; challenge: boolean }> {
  const segments = ((req.url ?? '').split('?')[0] ?? '').split('/').filter(s => s.length > 0);
  const challenge = segments[0] === 'challenge';
  if (challenge) {
    segments.shift();
  }
  if (req.method === 'GET') {
    if (segments.length !== 2) {
      throw new GatewayError(400, 'expected /{sender}/{data}.json or /challenge/{sender}/{data}.json');
    }
    return { sender: segments[0] as Hex, data: segments[1].replace(/\.json$/, '') as Hex, challenge };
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
    return { sender: body.sender as Hex, data: body.data as Hex, challenge };
  }
  throw new GatewayError(405, 'method not allowed');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body), 'utf8');
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.setHeader('content-length', String(buf.length));
  res.end(buf);
}

async function handle(deps: GatewayDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method === 'GET' && req.url === '/health') {
    return sendJson(res, 200, { status: 'ok' });
  }
  try {
    const { sender, data, challenge } = await parseRequest(req);
    if (!isAddressEqual(sender as Address, deps.config.accountRegistryAddress)) {
      throw new GatewayError(400, `unexpected sender ${sender}`);
    }
    if (challenge) {
      const nameHash = decodeChallengeNameHash(data);
      // Own throttle bucket: a challenge-flow resolution hits the gateway twice.
      if (!deps.rateLimiter.allow(clientIp(req), `challenge:${nameHash}`)) {
        throw new GatewayError(429, 'rate limit exceeded');
      }
      const challengeValue = bytesToHex(randomBytes(32));
      deps.log.info(`challenge for ${nameHash}: ${challengeValue}`);
      return sendJson(res, 200, { data: encodeAbiParameters(parseAbiParameters('bytes32'), [challengeValue]) });
    }
    const { nameHash, challengeResult } = decodeResolveRequest(data);
    if (challengeResult) {
      const { hashedChallenge, gasAtEntry, gasAfterHashing } = challengeResult;
      deps.log.info(
        `challenge result for ${nameHash}: hash=${hashedChallenge} gasAtEntry=${gasAtEntry} ` +
          `gasAfterHashing=${gasAfterHashing} hashingCost=${gasAtEntry - gasAfterHashing}`,
      );
    }
    // Throttle per (IP, name): one IP gets a bounded number of resolves for any single name.
    if (!deps.rateLimiter.allow(clientIp(req), nameHash)) {
      throw new GatewayError(429, 'rate limit exceeded');
    }
    const response = await computeResolveResponse(deps, nameHash);
    sendJson(res, 200, { data: response });
  } catch (err) {
    const status = err instanceof GatewayError ? err.status : 500;
    if (status >= 500) {
      deps.log.error(`gateway error: ${(err as Error).message}`);
    }
    sendJson(res, status, { message: (err as Error).message });
  }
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
): Promise<RunningGateway> {
  const log = createLogger('oxide:resolver:gateway');
  // Assert the `resolve` selector exists in the bound ABI so a stale build fails loudly here, not per-request.
  getAbiItem({ abi: RESOLVE_ABI, name: 'resolve' });
  const deps: GatewayDeps = { config, store, publicClient, rateLimiter, log };

  const server = createServer((req, res) => {
    void handle(deps, req, res).catch(err => {
      try {
        sendJson(res, 500, { message: (err as Error).message });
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
