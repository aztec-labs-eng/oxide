import { AztecAddress } from '@aztec/aztec.js/addresses';

import 'dotenv/config';
import type { Hex } from 'viem';

export const DEFAULT_TESTNET_NODE = 'https://rpc.testnet.aztec-labs.com';
export const DEFAULT_TESTNET_SPONSORED_FPC = '0x254082b62f9108d044b8998f212bb145619d91bfcd049461d74babb840181257';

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

// Free-tier RPCs cap eth_getLogs at 10k blocks, counting inclusively and against a drifting `latest`; 9k
// leaves headroom so a scan never races the cap.
export function logLookbackBlocks(): bigint {
  return BigInt(process.env.L1_LOG_LOOKBACK_BLOCKS ?? '9000');
}

export function resolverL2Address(): AztecAddress | undefined {
  const value = process.env.RESOLVER_L2_ADDRESS;
  return value ? AztecAddress.fromString(value) : undefined;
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
  return AztecAddress.fromString(requireEnv('L2_TOKEN_ADDRESS'));
}

/** L2 SIPABroadcaster the resolver publishes funded SIPAs through; recipients page their SIPA notes from it. */
export function sipaBroadcasterAddress(): AztecAddress {
  return AztecAddress.fromString(requireEnv('L2_SIPA_BROADCASTER_ADDRESS'));
}

/** OxideExitFixedProfitSubsidyManager — named in emitted L1-operation payloads so the executing relayer's
 *  batch quote clears its payout floor without a user-funded tip. */
export function exitSubsidyManagerAddress(): Hex {
  return requireEnv('EXIT_SUBSIDY_MANAGER_ADDRESS') as Hex;
}
