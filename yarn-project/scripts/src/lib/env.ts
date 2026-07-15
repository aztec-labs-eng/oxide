import { AztecAddress } from '@aztec/aztec.js/addresses';

import 'dotenv/config';
import type { Hex } from 'viem';

export const DEFAULT_TESTNET_NODE = 'https://rpc.testnet.aztec-labs.com';
// Oxide pins its own publicly-deployed SponsoredFPC: the canonical SponsoredFPC artifact deployed at a
// fixed non-zero salt, giving an address distinct from the node's genesis-injected FPC (salt 0) so the
// node indexes it via `getContract`. The address below is the universal-deploy address of the bundled
// SponsoredFPC artifact at PINNED_SPONSORED_FPC_SALT under the current `@aztec/*` toolchain. Address
// derivation is version-dependent, so this must be re-pinned whenever the aztec deps or the artifact change.
export const DEFAULT_TESTNET_SPONSORED_FPC = '0x2434439198e49171a35c18f6a7bd32cc193eabf708c629051d8a563f6d40e096';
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

export function logLookbackBlocks(): bigint {
  return BigInt(process.env.L1_LOG_LOOKBACK_BLOCKS ?? '10000');
}

export function resolverL2Address(): AztecAddress | undefined {
  const value = process.env.RESOLVER_L2_ADDRESS;
  return value ? AztecAddress.fromStringUnsafe(value) : undefined;
}

export function portalAddress(): Hex {
  return requireEnv('PORTAL_ADDRESS') as Hex;
}

/** L1 name Registry / CCIP resolver — the env-shared `shared.registry`. */
export function registryAddress(): Hex {
  return requireEnv('REGISTRY_ADDRESS') as Hex;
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
