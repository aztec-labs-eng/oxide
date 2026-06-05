import { AztecAddress } from '@aztec/aztec.js/addresses';

import 'dotenv/config';
import type { Hex } from 'viem';

export const DEFAULT_TESTNET_NODE = 'https://rpc.testnet.aztec-labs.com';
// Oxide pins its own publicly-deployed SponsoredFPC: the canonical SponsoredFPC artifact deployed at a
// fixed non-zero salt, giving an address distinct from the node's genesis-injected FPC (salt 0) so the
// node indexes it via `getContract`. The salt-derived address below is the universal-deploy address of
// `sponsored_fpc_5.0.0-nightly.20260528.json` at PINNED_SPONSORED_FPC_SALT.
export const DEFAULT_TESTNET_SPONSORED_FPC = '0x1a983c88b348d2e4505e78d41c022cebb82f7bcf70d072f8ea497a16614ea280';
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
  return AztecAddress.fromString(process.env.SPONSORED_FPC_ADDRESS ?? DEFAULT_TESTNET_SPONSORED_FPC);
}

export function ethereumHost(): string {
  return requireEnv('ETHEREUM_HOST');
}

export function l1PrivateKey(): Hex {
  return requireEnv('L1_PRIVATE_KEY') as Hex;
}

export function portalAddress(): Hex {
  return requireEnv('PORTAL_ADDRESS') as Hex;
}

export function nitroValidatorAddress(): Hex {
  return requireEnv('NITRO_VALIDATOR_ADDRESS') as Hex;
}

export function tokenAddress(): Hex {
  return requireEnv('TOKEN_ADDRESS') as Hex;
}

export function l2TokenAddress(): AztecAddress {
  return AztecAddress.fromString(requireEnv('L2_TOKEN_ADDRESS'));
}
