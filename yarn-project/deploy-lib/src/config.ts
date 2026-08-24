import { AztecAddress } from '@aztec/aztec.js/addresses';

import { KMSClient } from '@aws-sdk/client-kms';
import { createKmsAccount, resolveRegion } from '@aztec-labs-eng/kms-signer';
import 'dotenv/config';
import type { Hex, LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { cliCredentialProvider } from './credentials.js';

export const DEFAULT_TESTNET_NODE = 'https://rpc.testnet.aztec-labs.com';

export function requireEnvVar(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env var ${name}. See scripts/.env.example.`);
  }
  return value;
}

export function nodeUrl(): string {
  return process.env.AZTEC_NODE_URL ?? DEFAULT_TESTNET_NODE;
}

export function ethereumHost(): string {
  return requireEnvVar('ETHEREUM_HOST');
}

export function l1PrivateKey(): Hex {
  return requireEnvVar('L1_PRIVATE_KEY') as Hex;
}

export async function l1Account(): Promise<LocalAccount> {
  const keyId = process.env.OXIDE_L1_KMS_KEY_ID;
  if (!keyId) {
    return privateKeyToAccount(l1PrivateKey());
  }
  // Always inject the KMS client: the package's fallback resolves credentials through the SDK default
  // chain, which diverges from the CLI's on SSO — every other deploy-lib client resolves through the CLI.
  const region = resolveRegion(keyId, process.env.AWS_REGION ?? 'us-east-1');
  return await createKmsAccount({
    keyId,
    region,
    client: new KMSClient({ region, credentials: cliCredentialProvider() }),
    expectedAddress: process.env.OXIDE_L1_KMS_ADDRESS as `0x${string}` | undefined,
  });
}

export function logLookbackBlocks(): bigint {
  return BigInt(process.env.L1_LOG_LOOKBACK_BLOCKS ?? '9000');
}

export function resolverL2Address(): AztecAddress | undefined {
  const value = process.env.RESOLVER_L2_ADDRESS;
  return value ? AztecAddress.fromStringUnsafe(value) : undefined;
}

export function portalAddress(): Hex {
  return requireEnvVar('PORTAL_ADDRESS') as Hex;
}

export function accountRegistryAddress(): Hex {
  return requireEnvVar('ACCOUNT_REGISTRY_ADDRESS') as Hex;
}

export function accountFactoryAddress(): Hex {
  return requireEnvVar('ACCOUNT_FACTORY_ADDRESS') as Hex;
}

export function nitroValidatorAddress(): Hex {
  return requireEnvVar('NITRO_VALIDATOR_ADDRESS') as Hex;
}

export function tokenAddress(): Hex {
  return requireEnvVar('TOKEN_ADDRESS') as Hex;
}

export function l2TokenAddress(): AztecAddress {
  return AztecAddress.fromStringUnsafe(requireEnvVar('L2_TOKEN_ADDRESS'));
}

export function sipaBroadcasterAddress(): AztecAddress {
  return AztecAddress.fromStringUnsafe(requireEnvVar('L2_SIPA_BROADCASTER_ADDRESS'));
}
