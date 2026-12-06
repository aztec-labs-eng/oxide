import { AztecAddress } from '@aztec-labs/aztec.js/addresses';

import 'dotenv/config';
import type { Hex } from 'viem';

export const DEFAULT_TESTNET_NODE = 'https://rpc.testnet.aztec-labs.com';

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

export function nodeApiKey(): string | undefined {
  return process.env.AZTEC_NODE_API_KEY?.trim() || undefined;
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
  return AztecAddress.fromStringUnsafe(requireEnv('L2_TOKEN_ADDRESS'));
}

export function teeRegistryAddress(): Hex {
  return requireEnv('TEE_REGISTRY_ADDRESS') as Hex;
}
