import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import { secp256k1 } from '@oxide/resolver-lib/libsecp256k1.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';
import { OFAC_SDN_LIST_URL } from '@oxide/watcher-lib/sanctions';

import { type Hex, hexToBytes, isHex } from 'viem';

/** Config for submitting the SIPA broadcast tx.*/
export type SipaBroadcasterConfig = {
  aztecNodeUrl: string;
  sipaBroadcasterAddress: AztecAddress;
  accountSecret: Hex;
  accountSalt: Hex;
};

/**
 * Which halves of the service this process runs: `all` = gateway + watcher in one process on local state (dev/e2e),
 * `gateway` = stateless CCIP gateway instances on the shared SQL store, `watcher` = the singleton deposit
 * watcher/broadcaster on the same shared store, `prover` = the SQS-fed filler of the interim proof cache.
 */
export type ResolverMode = 'all' | 'gateway' | 'watcher' | 'prover';

/**
 * Which ingress fronts this listener, and therefore where the true client IP has to come from for rate-limiter
 * bucketing:
 *   - `none`      → socket peer address; every forwarded-for header is ignored as client-controlled
 *   - `apigw`     → API Gateway is the sole hop; last `X-Forwarded-For` entry is what API Gateway appended
 *   - `cloudfront`→ CloudFront + API Gateway; read `CloudFront-Viewer-Address`, which CloudFront sets itself and
 *                   strips any client-supplied version of, so it is unforgeable. XFF is now a two-hop chain and its
 *                   last entry is API Gateway's view of the CloudFront edge IP — useless as a client identifier.
 */
export type ProxyKind = 'none' | 'apigw' | 'cloudfront';

export type ResolverConfig = {
  mode: ResolverMode;
  /** Circuit `resolverPrivateKey` (32 bytes). The matching public key must be registered on-chain. */
  resolverPrivateKey: Uint8Array;
  resolverPublicKey: Secp256k1Point;
  /** AccountRegistry — user/resolver record reads, and the append-only SIPAResolver list the gateway accepts
   *  EIP-3668 senders from. */
  accountRegistryAddress: EthAddress;
  /** SIPAFactory — SIPA create2 address prediction targets it. */
  sipaFactoryAddress: EthAddress;
  l1RpcUrl: string;
  /** ERC20s a SIPA may be funded with; the watcher scans Transfer events to SIPAs across all of them. */
  depositTokens: EthAddress[];
  /** Max blocks per `eth_getLogs` request when scanning Transfer events. */
  logScanWindow: bigint;
  /** URL of the OFAC SDN to use to screen ethereum addresses. */
  sdnUrl: string;
  httpHost: string;
  httpPort: number;
  /**
   * Which ingress fronts this listener. Wrong either way breaks rate limiting — trusting a hop that is not there lets
   * clients forge their bucket; not trusting one that is buckets everyone under the proxy's address.
   */
  proxyKind: ProxyKind;
  pollIntervalMs: number;
  /** Local state dir: LMDB store (when no dbUrl) + the watcher's SQLite transfer cache. Absent in gateway mode. */
  dataDir?: string;
  /** Per-(client IP, resolved name) cap: at most this many resolves an hour for one IP+name pair. */
  requestsPerHour: number;
  /** Shared SQL store URL. Required in gateway/watcher modes; absent in `all` mode → LMDB at dataDir. */
  dbUrl?: string;
  /** CA bundle for TLS to the SQL store (the baked RDS bundle in prod). */
  dbCaPath?: string;
  /** Shared rate-limiter store URL. Required wherever the CCIP gateway runs; the watcher never rate-limits. */
  redisUrl?: string;
  /** Explicit proving thread count; absent → the bb default (min(16, cores)). */
  proverThreads?: number;
  /** Native acvm binary solving the circuit witness; absent → the wasm solver bundled with noir_js. */
  acvmBinaryPath?: string;
  /** Absent in gateway and prover modes — only the watcher broadcasts. */
  sipaBroadcaster?: SipaBroadcasterConfig;
  /**
   * SQS queue carrying proof-cache jobs. Absent disables the cache everywhere: the gateway proves every resolve
   * inline, the watcher posts no jobs, and prover mode refuses to start.
   */
  proofJobQueueUrl?: string;
  /** Lower bound of the `NameClaimed` scan the watcher ingests known users from. */
  registryStartBlock: bigint;
  /** Known users the watcher sweeps per poll. 50 covers about 20k users in 80 minutes at the default cadence. */
  sweepPageSize: number;
};

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`missing required env var: ${name}`);
  }
  return value;
}

function optionalEnv(name: string): string | undefined {
  const value = process.env[name];
  return value === '' ? undefined : value;
}

function requireHex32(name: string): Hex {
  const value = requireEnv(name);
  if (!isHex(value) || hexToBytes(value).length !== 32) {
    throw new Error(`${name} must be a 32-byte hex string`);
  }
  return value;
}

function loadSipaBroadcasterConfig(): SipaBroadcasterConfig {
  return {
    aztecNodeUrl: requireEnv('OXIDE_RESOLVER_AZTEC_NODE_URL'),
    sipaBroadcasterAddress: AztecAddress.fromStringUnsafe(requireHex32('OXIDE_RESOLVER_SIPA_BROADCASTER_ADDRESS')),
    accountSecret: requireHex32('OXIDE_RESOLVER_L2_ACCOUNT_SECRET'),
    accountSalt: requireHex32('OXIDE_RESOLVER_L2_ACCOUNT_SALT'),
  };
}

function loadMode(): ResolverMode {
  const mode = optionalEnv('OXIDE_RESOLVER_MODE') ?? 'all';
  if (mode !== 'all' && mode !== 'gateway' && mode !== 'watcher' && mode !== 'prover') {
    throw new Error(`OXIDE_RESOLVER_MODE must be all, gateway, watcher or prover (got '${mode}')`);
  }
  return mode;
}

function loadProxyKind(mode: ResolverMode): ProxyKind {
  // In production, the gateway Lambda sits behind CloudFront in front of API Gateway; the deploy sets this env var
  // explicitly. If it is unset (dev image, or a bare API-GW-only deploy), fall back to `apigw` in gateway mode and
  // `none` everywhere else — that matches the pre-CloudFront default without a client-controlled bucket.
  const raw = optionalEnv('OXIDE_RESOLVER_PROXY_KIND');
  if (raw === undefined) {
    return mode === 'gateway' ? 'apigw' : 'none';
  }
  if (raw !== 'none' && raw !== 'apigw' && raw !== 'cloudfront') {
    throw new Error(`OXIDE_RESOLVER_PROXY_KIND must be none, apigw or cloudfront (got '${raw}')`);
  }
  return raw;
}

export function loadConfig(): ResolverConfig {
  const mode = loadMode();

  const resolverPrivateKey = hexToBytes(requireHex32('OXIDE_RESOLVER_PRIVATE_KEY'));
  if (!secp256k1.privateKeyVerify(resolverPrivateKey)) {
    throw new Error('OXIDE_RESOLVER_PRIVATE_KEY is not a valid secp256k1 scalar');
  }
  const resolverPublicKey = Secp256k1Point.fromSec1(secp256k1.publicKeyCreate(resolverPrivateKey, false));

  // Required: the watcher advances its scan cursor whether or not it has tokens to scan, so booting with an empty
  // list would silently skip every deposit made before one is configured.
  const depositTokens = requireEnv('OXIDE_RESOLVER_DEPOSIT_TOKENS')
    .split(',')
    .map(t => t.trim())
    .filter(t => t.length > 0)
    .map(t => EthAddress.fromString(t));
  if (depositTokens.length === 0) {
    throw new Error('OXIDE_RESOLVER_DEPOSIT_TOKENS must list at least one token');
  }

  const dbUrl = optionalEnv('OXIDE_RESOLVER_DB_URL');
  if (mode !== 'all' && !dbUrl) {
    throw new Error(`OXIDE_RESOLVER_DB_URL is required in ${mode} mode — split modes share one SQL store`);
  }

  const proofJobQueueUrl = optionalEnv('OXIDE_RESOLVER_PROOF_JOB_QUEUE_URL');
  if (mode === 'prover' && !proofJobQueueUrl) {
    throw new Error('prover mode requires OXIDE_RESOLVER_PROOF_JOB_QUEUE_URL — it has nothing to serve without it');
  }

  const redisUrl = optionalEnv('OXIDE_RESOLVER_REDIS_URL');
  // Only the halves that answer CCIP requests rate-limit; the watcher and the prover take no client traffic.
  if ((mode === 'all' || mode === 'gateway') && !redisUrl) {
    // The gateway is deployed as a fleet, so a per-instance bucket would multiply the limit by the instance count and
    // reset on every cold start. There is no configuration in which it limits anything without a shared store.
    throw new Error(`${mode} mode requires OXIDE_RESOLVER_REDIS_URL — the rate limit is fleet-wide or it is nothing`);
  }

  const proverThreads = optionalEnv('OXIDE_RESOLVER_PROVER_THREADS');

  return {
    mode,
    resolverPrivateKey,
    resolverPublicKey,
    accountRegistryAddress: EthAddress.fromString(requireEnv('OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS')),
    sipaFactoryAddress: EthAddress.fromString(requireEnv('OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS')),
    l1RpcUrl: requireEnv('OXIDE_RESOLVER_L1_RPC_URL'),
    depositTokens,
    logScanWindow: BigInt(optionalEnv('OXIDE_RESOLVER_LOG_SCAN_WINDOW') ?? '1000'),
    sdnUrl: optionalEnv('OXIDE_RESOLVER_SDN_URL') ?? OFAC_SDN_LIST_URL,
    httpHost: optionalEnv('OXIDE_RESOLVER_HTTP_HOST') ?? '127.0.0.1',
    httpPort: parseInt(optionalEnv('OXIDE_RESOLVER_HTTP_PORT') ?? '8081', 10),
    // Gateway instances always sit behind an ingress. The rest of the postures default to a direct connection, so a
    // dev run reads the socket address rather than a header the client controls.
    proxyKind: loadProxyKind(mode),
    // Default to one Ethereum slot; polling faster than blocks land just re-scans the same chain tip.
    pollIntervalMs: parseInt(optionalEnv('OXIDE_RESOLVER_POLL_INTERVAL_MS') ?? '12000', 10),
    dataDir: mode === 'gateway' || mode === 'prover' ? undefined : requireEnv('OXIDE_RESOLVER_DATA_DIR'),
    requestsPerHour: parseInt(optionalEnv('OXIDE_RESOLVER_RATE_REQUESTS_PER_HOUR') ?? '100', 10),
    dbUrl,
    dbCaPath: optionalEnv('OXIDE_RESOLVER_DB_CA_PATH'),
    redisUrl,
    proverThreads: proverThreads ? parseInt(proverThreads, 10) : undefined,
    acvmBinaryPath: optionalEnv('OXIDE_RESOLVER_ACVM_BINARY_PATH'),
    sipaBroadcaster: mode === 'gateway' || mode === 'prover' ? undefined : loadSipaBroadcasterConfig(),
    proofJobQueueUrl,
    registryStartBlock: BigInt(optionalEnv('OXIDE_RESOLVER_REGISTRY_START_BLOCK') ?? '0'),
    sweepPageSize: parseInt(optionalEnv('OXIDE_RESOLVER_SWEEP_PAGE_SIZE') ?? '50', 10),
  };
}
