import { AztecAddress } from '@aztec/aztec.js/addresses';

import 'dotenv/config';
import type { Hex } from 'viem';

export const DEFAULT_TESTNET_NODE = 'https://rpc.testnet.aztec-labs.com';
export const DEFAULT_TESTNET_SPONSORED_FPC = '0x05b3ff4b43c662bfca919dbffece74edc750514f22f3f6479188dd176f6ef81c';
export const PINNED_SPONSORED_FPC_SALT = 1n;

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env var ${name}. See scripts/.env.example.`);
  }
  return value;
}

export function nodeUrl(): string {
  return process.env.AZTEC_NODE_URL ?? DEFAULT_TESTNET_NODE;
}

export function sponsoredFpcAddress(): AztecAddress {
  return AztecAddress.fromStringUnsafe(process.env.SPONSORED_FPC_ADDRESS ?? DEFAULT_TESTNET_SPONSORED_FPC);
}

export function ethereumHost(): string {
  return requireEnv('ETHEREUM_HOST');
}

export function l1PrivateKey(): Hex {
  return requireEnv('L1_PRIVATE_KEY') as Hex;
}

// Free-tier RPCs cap eth_getLogs at 10k blocks, counting inclusively and against a drifting `latest`; 9k
// leaves headroom so a scan never races the cap.
export function logLookbackBlocks(): bigint {
  return BigInt(process.env.L1_LOG_LOOKBACK_BLOCKS ?? '9000');
}

export function resolverL2Address(): AztecAddress | undefined {
  const value = process.env.RESOLVER_L2_ADDRESS;
  return value ? AztecAddress.fromStringUnsafe(value) : undefined;
}

export function portalAddress(): Hex {
  return requireEnv('PORTAL_ADDRESS') as Hex;
}

/** L1 AccountRegistry / CCIP resolver — the env-shared `shared.accountRegistry`. */
export function accountRegistryAddress(): Hex {
  return requireEnv('ACCOUNT_REGISTRY_ADDRESS') as Hex;
}

/** OxideAccountFactory — deterministically deploys an account's ERC-4337 smart account from its bootstrap key. */
export function accountFactoryAddress(): Hex {
  return requireEnv('ACCOUNT_FACTORY_ADDRESS') as Hex;
}

export function nitroValidatorAddress(): Hex {
  return requireEnv('NITRO_VALIDATOR_ADDRESS') as Hex;
}

export function tokenAddress(): Hex {
  return requireEnv('TOKEN_ADDRESS') as Hex;
}

export function l2TokenAddress(): AztecAddress {
  return AztecAddress.fromStringUnsafe(requireEnv('L2_TOKEN_ADDRESS'));
}

/** L2 SIPABroadcaster the resolver publishes funded SIPAs through; recipients page their SIPA notes from it. */
export function sipaBroadcasterAddress(): AztecAddress {
  return AztecAddress.fromStringUnsafe(requireEnv('L2_SIPA_BROADCASTER_ADDRESS'));
}
