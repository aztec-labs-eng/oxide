import { AztecAddress } from '@aztec/aztec.js/addresses';

import { createKmsAccount } from '@aztec-labs-eng/kms-signer';
import 'dotenv/config';
import type { Hex, LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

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

export function ethereumHost(): string {
  return requireEnv('ETHEREUM_HOST');
}

export function l1PrivateKey(): Hex {
  return requireEnv('L1_PRIVATE_KEY') as Hex;
}

/**
 * The L1 signer, as a viem account. Every path that takes its key from `hydrateProcessEnvFor` goes
 * through here: `createExtendedL1Client` accepts any `LocalAccount`, and a KMS-backed account is one.
 *
 * KMS when the deployer key is provisioned (`hydrateProcessEnvFor` exports the handles it published),
 * the raw key otherwise — both stay until the whole estate has moved, so an env without `infra/keys`
 * applied still deploys and a KMS problem never blocks a rebuild.
 *
 * `expectedAddress` is not belt-and-braces. KMS returns only (r, s); the recovery id is found by
 * trying both parities and matching the derived address, so getting the key wrong does not throw —
 * it yields a well-formed signature that recovers to a different address, which surfaces later as
 * an unfunded sender or a revert on an owner-gated call. Asserting here fails at construction
 * instead, against the address the registry published.
 *
 * Async because a KMS-backed account must fetch its public key to derive an address.
 *
 * `fund_sponsored_fpc` is deliberately not a caller — it is a standalone local-rollup script with
 * its own funder key and its own env plumbing, not part of the AWS deploy flow.
 */
export async function l1Account(): Promise<LocalAccount> {
  const keyId = process.env.OXIDE_L1_KMS_KEY_ID;
  if (!keyId) {
    return privateKeyToAccount(l1PrivateKey());
  }
  // Awaited rather than returned: the address assertion and the GetPublicKey call both happen here,
  // so a bad key surfaces with this frame on the stack instead of at the first signature.
  return await createKmsAccount({
    keyId,
    region: process.env.AWS_REGION ?? 'us-east-1',
    expectedAddress: process.env.OXIDE_L1_KMS_ADDRESS as `0x${string}` | undefined,
  });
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

/** L1 AccountRegistry / CCIP resolver — the deployment-env-shared `shared.accountRegistry`. */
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
