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

export function fpcFunderAddress(): Hex {
  return requireEnv('FPC_FUNDER_ADDRESS') as Hex;
}

/** L1 NameRegistry — the deployment-env-shared `shared.nameRegistry` root; the metadata registry is read through it. */
export function nameRegistryAddress(): Hex {
  return requireEnv('NAME_REGISTRY_ADDRESS') as Hex;
}

/** L1 Resolver — the deployment-env-shared `shared.sipaResolver` module CCIP resolution goes through. Named
 *  rather than read off `NameRegistry.resolver`, because a deployment env that preserves its registry across
 *  generations keeps that pointer on the module an earlier generation's SIPA implementations need. */
export function sipaResolverAddress(): Hex {
  return requireEnv('SIPA_RESOLVER_ADDRESS') as Hex;
}

/** L1 deposit SIPA factory — the create2 deployer of the deposit SIPAs that the resolver predicts. */
export function depositSIPAFactoryAddress(): Hex {
  return requireEnv('DEPOSIT_SIPA_FACTORY_ADDRESS') as Hex;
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

export function teeRegistryAddress(): Hex {
  return requireEnv('TEE_REGISTRY_ADDRESS') as Hex;
}

/** PlainWithdrawalExecutor bound to the Portal and token above; `ops:withdraw-initiate` checks the binding on chain. */
export function plainWithdrawalExecutorAddress(): Hex {
  return requireEnv('PLAIN_WITHDRAWAL_EXECUTOR_ADDRESS') as Hex;
}

export function broadcasterAddress(): AztecAddress {
  return AztecAddress.fromStringUnsafe(requireEnv('L2_BROADCASTER_ADDRESS'));
}
