// CCIP http service that is exposed by the ResolverService
import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import { predictSIPA } from '@oxide/l1-contracts';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { computeSharedSecretSalt, deriveRecoveryAddress } from '@oxide/resolver-lib/resolution.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';
import { generateResolutionProof } from '@oxide/resolver-proof';

import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import {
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
// Minimal `resolve(bytes,bytes)` fragment — recovers the wrapped `addr(node)` call the sender forwarded.
const RESOLVE_ABI = parseAbi(['function resolve(bytes name, bytes data) view returns (bytes)']);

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

/** Recovers the queried `nameHash` from a CCIP `resolve(name, addr(node))` calldata blob. */
function decodeNameHash(callData: Hex): Hex {
  const { args } = decodeFunctionData({ abi: RESOLVE_ABI, data: callData });
  const inner = args[1] as Hex;
  const decoded = decodeFunctionData({ abi: ADDR_RESOLVER_ABI, data: inner });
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
    readRegistration(publicClient, config.accountRegistryAddress.toString(), nameHash),
    publicClient.getBlock(),
  ]);

  const day = dayFromTimestamp(block.timestamp);
  const nonce = await store.nextNonce(userAddress, day);

  const userPublicKey = new Secp256k1Point(user.stealthPublicKey.x, user.stealthPublicKey.y);
  const userL2Address = AztecAddress.fromStringUnsafe(user.l2Address);
  const sharedSecretSalt = computeSharedSecretSalt(userPublicKey, config.resolverPrivateKey, day, nonce);
  const recipientCommitment = bytesToHex(
    (await computeRecipientCommitment(sharedSecretSalt, userL2Address)).toBuffer(),
  );
  const recoveryAddress = deriveRecoveryAddress(userPublicKey, sharedSecretSalt);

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
      config.accountRegistryAddress.toString(),
      recipientCommitment,
      recoveryAddress.toString(),
      user.rollupVersion,
      resolver.depositPool,
      resolver.depositFeeStore,
      true, // CCIP resolutions always produce resweepable SIPAs.
    ),
  ]);

  await store.putResolution({
    recipientCommitment,
    sharedSecretSalt: bytesToHex(sharedSecretSalt.toBuffer()),
    recoveryAddress,
    recipientL2Address: user.l2Address,
    rollupVersion: user.rollupVersion,
    depositPool: EthAddress.fromString(resolver.depositPool),
    depositFeeStore: EthAddress.fromString(resolver.depositFeeStore),
    sipa: EthAddress.fromString(sipa),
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
 * Parses `{sender}` / `{data}` out of an EIP-3668 GET (`/{sender}/{data}.json`) or POST body.
 *
 * TODO(GK-740): For prod replace this hand-rolled parsing with a standard framework with more validation, e.g. Express
 * + body-parser. See https://linear.app/aztec-labs/issue/GK-740
 */
async function parseRequest(req: IncomingMessage): Promise<{ sender: Hex; data: Hex }> {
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
    const { sender, data } = await parseRequest(req);
    if (!isAddressEqual(sender, deps.config.accountRegistryAddress.toString())) {
      throw new GatewayError(400, `unexpected sender ${sender}`);
    }
    const nameHash = decodeNameHash(data);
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
