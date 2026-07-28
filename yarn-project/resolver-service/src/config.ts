import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import { secp256k1 } from '@oxide/resolver-lib/libsecp256k1.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';

import { type Hex, hexToBytes, isHex } from 'viem';

/** Config for submitting the SIPA broadcast tx.*/
export type SipaBroadcasterConfig = {
  aztecNodeUrl: string;
  sipaBroadcasterAddress: AztecAddress;
  accountSecret: Hex;
  accountSalt: Hex;
  /** SponsoredFPC paying broadcast fees. Absent → the account pays from its own fee-juice balance. */
  sponsoredFpcAddress?: AztecAddress;
  /** Path to the SponsoredFPC artifact, if none uses the bundled build. */
  sponsoredFpcArtifactPath?: string;
};

export type ResolverConfig = {
  /** Circuit `resolverPrivateKey` (32 bytes). The matching public key must be registered on-chain. */
  resolverPrivateKey: Uint8Array;
  resolverPublicKey: Secp256k1Point;
  accountRegistryAddress: EthAddress;
  l1RpcUrl: string;
  /** ERC20s a SIPA may be funded with; the watcher scans Transfer events to SIPAs across all of them. */
  depositTokens: EthAddress[];
  /** Max blocks per `eth_getLogs` request when scanning Transfer events. */
  logScanWindow: bigint;
  httpHost: string;
  httpPort: number;
  pollIntervalMs: number;
  dataDir: string;
  /** Per-(client IP, resolved name) cap: at most this many resolves an hour for one IP+name pair. */
  requestsPerHour: number;
  sipaBroadcaster: SipaBroadcasterConfig;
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
    sponsoredFpcAddress: optionalEnv('OXIDE_RESOLVER_SPONSORED_FPC_ADDRESS')
      ? AztecAddress.fromStringUnsafe(requireHex32('OXIDE_RESOLVER_SPONSORED_FPC_ADDRESS'))
      : undefined,
    sponsoredFpcArtifactPath: optionalEnv('OXIDE_RESOLVER_SPONSORED_FPC_ARTIFACT_PATH'),
  };
}

export function loadConfig(): ResolverConfig {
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

  return {
    resolverPrivateKey,
    resolverPublicKey,
    accountRegistryAddress: EthAddress.fromString(requireEnv('OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS')),
    l1RpcUrl: requireEnv('OXIDE_RESOLVER_L1_RPC_URL'),
    depositTokens,
    logScanWindow: BigInt(optionalEnv('OXIDE_RESOLVER_LOG_SCAN_WINDOW') ?? '1000'),
    httpHost: optionalEnv('OXIDE_RESOLVER_HTTP_HOST') ?? '127.0.0.1',
    httpPort: parseInt(optionalEnv('OXIDE_RESOLVER_HTTP_PORT') ?? '8081', 10),
    // Default to one Ethereum slot; polling faster than blocks land just re-scans the same chain tip.
    pollIntervalMs: parseInt(optionalEnv('OXIDE_RESOLVER_POLL_INTERVAL_MS') ?? '12000', 10),
    dataDir: requireEnv('OXIDE_RESOLVER_DATA_DIR'),
    requestsPerHour: parseInt(optionalEnv('OXIDE_RESOLVER_RATE_REQUESTS_PER_HOUR') ?? '20', 10),
    sipaBroadcaster: loadSipaBroadcasterConfig(),
  };
}
