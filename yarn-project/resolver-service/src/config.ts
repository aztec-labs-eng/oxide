import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import { secp256k1 } from '@oxide/resolver-lib/libsecp256k1.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';
import { OFAC_SDN_LIST_URL } from '@oxide/watcher-lib/sanctions';

import { type Hex, hexToBytes, isHex } from 'viem';

import { MEMORY_RATE_LIMITER_URL } from './memory_rate_limiter.js';

/** Config for submitting the SIPA broadcast tx.*/
export type SipaBroadcasterConfig = {
  aztecNodeUrl: string;
  aztecNodeApiKey?: string;
  broadcasterAddress: AztecAddress;
  accountSecret: Hex;
  accountSalt: Hex;
  operationExecutor: EthAddress;
  /** The `DepositSubsidy` of each payout token, keyed by the lowercase token address. A sweep whose payout token has
   *  no subsidy goes without one. See `depositPayoutTokenFor`. */
  depositSubsidies: Map<string, EthAddress>;
  /** The environment deployment manifest (`releases.json`). Its deployments and their `revisions` list the SIPA
   *  factories, deposit implementations and deposit subsidies of earlier generations, so the broadcaster can sweep an
   *  address that an earlier generation issued. Absent → only addresses of the configured factory are swept. */
  deploymentManifestUrl?: string;
};

/**
 * Which halves of the service this process runs: `all` = gateway + watcher in one process on local state (dev/e2e),
 * `gateway` = stateless CCIP gateway instances on the shared SQL store, `watcher` = the singleton deposit
 * watcher/broadcaster on the same shared store.
 */
export type ResolverMode = 'all' | 'gateway' | 'watcher';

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
  resolverPrivateKey?: Uint8Array;
  resolverPublicKey?: Secp256k1Point;
  /** NameRegistry — the root every record read goes through. */
  nameRegistryAddress: EthAddress;
  /** The Resolver module this gateway answers for, and the only `sender` an EIP-3668 callback may name. Configured
   *  rather than read off `NameRegistry.resolver`, because a deployment env that preserves its registry across
   *  generations keeps that pointer on the module an earlier Pool needs. */
  resolverAddress: EthAddress;
  /** The deposit SIPA factory — SIPA create2 address prediction targets it. It must be the factory of the on-chain
   *  resolver, `Resolver.DEPOSIT_SIPA_FACTORY`. */
  depositSIPAFactoryAddress: EthAddress;
  l1RpcUrl: string;
  /** ERC20s a SIPA may be funded with; the watcher scans Transfer events to SIPAs across all of them. */
  depositTokens: EthAddress[];
  /** Max blocks per `eth_getLogs` request when scanning Transfer events. */
  logScanWindow: bigint;
  /** Reviewed first block for a new watcher database; never rewinds an existing cursor. */
  scanFloorBlock?: bigint;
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
  dbSchema?: string;
  /** CA bundle for TLS to the SQL store (the baked RDS bundle in prod). */
  dbCaPath?: string;
  /** Shared rate-limiter store URL. Required wherever the CCIP gateway runs; the watcher never rate-limits. */
  redisUrl?: string;
  /** Explicit proving thread count; absent → the bb default (min(16, cores)). */
  proverThreads?: number;
  /** Native `noir-execute` binary solving the circuit witness; absent → the wasm solver bundled with noir_js. */
  noirExecuteBinaryPath?: string;
  /** Absent in gateway mode — only the watcher broadcasts. */
  sipaBroadcaster?: SipaBroadcasterConfig;
  /** The resolver operator this process runs for. Absent in dev and e2e runs. */
  operatorId?: string;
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
    aztecNodeApiKey: optionalEnv('OXIDE_RESOLVER_AZTEC_NODE_API_KEY'),
    broadcasterAddress: AztecAddress.fromStringUnsafe(requireHex32('OXIDE_RESOLVER_BROADCASTER_ADDRESS')),
    accountSecret: requireHex32('OXIDE_RESOLVER_L2_ACCOUNT_SECRET'),
    accountSalt: requireHex32('OXIDE_RESOLVER_L2_ACCOUNT_SALT'),
    operationExecutor: EthAddress.fromString(requireEnv('OXIDE_RESOLVER_OPERATION_EXECUTOR')),
    depositSubsidies: parseDepositSubsidies(optionalEnv('OXIDE_RESOLVER_DEPOSIT_SUBSIDIES')),
    deploymentManifestUrl: parseManifestUrl(optionalEnv('OXIDE_RESOLVER_DEPLOYMENT_MANIFEST_URL')),
  };
}

/** Accepts an HTTP(S) URL without credentials. */
export function parseManifestUrl(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`OXIDE_RESOLVER_DEPLOYMENT_MANIFEST_URL is not a URL (got '${value}')`);
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
    throw new Error('OXIDE_RESOLVER_DEPLOYMENT_MANIFEST_URL must be a credential-free HTTP(S) URL');
  }
  return value;
}

/** Parses `token=subsidy,token=subsidy`. Each token can have one subsidy only. */
export function parseDepositSubsidies(value: string | undefined): Map<string, EthAddress> {
  const subsidies = new Map<string, EthAddress>();
  const pairs = (value ?? '')
    .split(',')
    .map(pair => pair.trim())
    .filter(pair => pair.length > 0);
  for (const pair of pairs) {
    const [token, subsidy, ...rest] = pair.split('=').map(part => part.trim());
    if (!token || !subsidy || rest.length > 0) {
      throw new Error(`OXIDE_RESOLVER_DEPOSIT_SUBSIDIES must list token=subsidy pairs (got '${pair}')`);
    }
    const key = EthAddress.fromString(token).toString().toLowerCase();
    if (subsidies.has(key)) {
      throw new Error(`OXIDE_RESOLVER_DEPOSIT_SUBSIDIES lists token ${token} twice`);
    }
    subsidies.set(key, EthAddress.fromString(subsidy));
  }
  return subsidies;
}

function loadMode(): ResolverMode {
  const mode = optionalEnv('OXIDE_RESOLVER_MODE') ?? 'all';
  if (mode !== 'all' && mode !== 'gateway' && mode !== 'watcher') {
    throw new Error(`OXIDE_RESOLVER_MODE must be all, gateway or watcher (got '${mode}')`);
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

  const resolverPrivateKey = mode === 'watcher' ? undefined : hexToBytes(requireHex32('OXIDE_RESOLVER_PRIVATE_KEY'));
  if (resolverPrivateKey && !secp256k1.privateKeyVerify(resolverPrivateKey)) {
    throw new Error('OXIDE_RESOLVER_PRIVATE_KEY is not a valid secp256k1 scalar');
  }
  const resolverPublicKey = resolverPrivateKey
    ? Secp256k1Point.fromSec1(secp256k1.publicKeyCreate(resolverPrivateKey, false))
    : undefined;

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

  const redisUrl = optionalEnv('OXIDE_RESOLVER_REDIS_URL');
  if (mode !== 'watcher' && !redisUrl) {
    // The gateway is deployed as a fleet, so a per-instance bucket would multiply the limit by the instance count and
    // reset on every cold start. Only `all` mode, which runs as one process, can use the in-process limiter.
    throw new Error(`${mode} mode requires OXIDE_RESOLVER_REDIS_URL — the rate limit is fleet-wide or it is nothing`);
  }
  if (mode === 'gateway' && redisUrl === MEMORY_RATE_LIMITER_URL) {
    throw new Error(`gateway mode requires a shared OXIDE_RESOLVER_REDIS_URL, not ${MEMORY_RATE_LIMITER_URL}`);
  }

  const proverThreads = optionalEnv('OXIDE_RESOLVER_PROVER_THREADS');
  const scanFloor = optionalEnv('OXIDE_RESOLVER_SCAN_FLOOR_BLOCK');
  if (mode === 'watcher' && scanFloor === undefined) {
    throw new Error('OXIDE_RESOLVER_SCAN_FLOOR_BLOCK is required in watcher mode');
  }
  if (scanFloor !== undefined && !/^[0-9]+$/.test(scanFloor)) {
    throw new Error('OXIDE_RESOLVER_SCAN_FLOOR_BLOCK must be a nonnegative block number');
  }
  const requestsPerHour = optionalEnv('OXIDE_RESOLVER_RATE_REQUESTS_PER_HOUR') ?? '100';
  if (!/^[1-9][0-9]*$/.test(requestsPerHour)) {
    throw new Error('OXIDE_RESOLVER_RATE_REQUESTS_PER_HOUR must be a positive whole number');
  }

  return {
    mode,
    resolverPrivateKey,
    resolverPublicKey,
    nameRegistryAddress: EthAddress.fromString(requireEnv('OXIDE_RESOLVER_NAME_REGISTRY_ADDRESS')),
    resolverAddress: EthAddress.fromString(requireEnv('OXIDE_RESOLVER_ADDRESS')),
    depositSIPAFactoryAddress: EthAddress.fromString(requireEnv('OXIDE_RESOLVER_DEPOSIT_SIPA_FACTORY_ADDRESS')),
    l1RpcUrl: requireEnv('OXIDE_RESOLVER_L1_RPC_URL'),
    depositTokens,
    logScanWindow: BigInt(optionalEnv('OXIDE_RESOLVER_LOG_SCAN_WINDOW') ?? '1000'),
    scanFloorBlock: scanFloor === undefined ? undefined : BigInt(scanFloor),
    sdnUrl: optionalEnv('OXIDE_RESOLVER_SDN_URL') ?? OFAC_SDN_LIST_URL,
    httpHost: optionalEnv('OXIDE_RESOLVER_HTTP_HOST') ?? '127.0.0.1',
    httpPort: parseInt(optionalEnv('OXIDE_RESOLVER_HTTP_PORT') ?? '8081', 10),
    // Gateway instances always sit behind an ingress. The rest of the postures default to a direct connection, so a
    // dev run reads the socket address rather than a header the client controls.
    proxyKind: loadProxyKind(mode),
    // Default to one Ethereum slot; polling faster than blocks land just re-scans the same chain tip.
    pollIntervalMs: parseInt(optionalEnv('OXIDE_RESOLVER_POLL_INTERVAL_MS') ?? '12000', 10),
    dataDir: mode === 'gateway' ? undefined : requireEnv('OXIDE_RESOLVER_DATA_DIR'),
    requestsPerHour: parseInt(requestsPerHour, 10),
    dbUrl,
    dbSchema: optionalEnv('OXIDE_RESOLVER_DB_SCHEMA'),
    dbCaPath: optionalEnv('OXIDE_RESOLVER_DB_CA_PATH'),
    redisUrl,
    proverThreads: proverThreads ? parseInt(proverThreads, 10) : undefined,
    noirExecuteBinaryPath: optionalEnv('OXIDE_RESOLVER_NOIR_EXECUTE_BINARY_PATH'),
    sipaBroadcaster: mode === 'gateway' ? undefined : loadSipaBroadcasterConfig(),
    operatorId: optionalEnv('OXIDE_RESOLVER_OPERATOR_ID'),
  };
}
