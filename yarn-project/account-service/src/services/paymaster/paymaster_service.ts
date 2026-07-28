import type { PackedUserOperation } from '@oxide/l1-contracts';

import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { optionalEnv, requireAddress, requireEnv, requireHex32, requireNumber } from '../../env.js';
import { type SponsoredFields, loadPimlicoConfig } from '../../pimlico_client.js';
import type { SubService } from '../../subservice.js';
import { PimlicoPaymasterService } from './pimlico_paymaster_service.js';
import { SelfPaymasterService } from './self_paymaster_service.js';

/**
 * The result of sponsoring an op: exactly the fields the sponsorship fixed (the account signs over all of
 * them), never the caller's own fields. `validUntil`/`validAfter` are 0 when unbounded or managed by the
 * sponsor internally.
 */
export type Sponsorship = SponsoredFields & { validUntil: bigint; validAfter: bigint };

/** Sponsors UserOps. Read-only on chain; never submits. */
export interface PaymasterService extends SubService {
  getInfo(): Record<string, unknown>;
  sponsor(op: PackedUserOperation): Promise<Sponsorship>;
}

/** Boot-time mode switch: Pimlico's paymaster when `OXIDE_ACCOUNT_PIMLICO_API_KEY` is set, else our own. */
export function createPaymasterService(): PaymasterService {
  const chainId = requireNumber('OXIDE_ACCOUNT_CHAIN_ID');
  const l1RpcUrl = requireEnv('OXIDE_ACCOUNT_L1_RPC_URL');
  const pimlico = loadPimlicoConfig(chainId);
  if (pimlico) {
    return PimlicoPaymasterService.create({ pimlico });
  }
  return SelfPaymasterService.create({
    chainId,
    l1RpcUrl,
    paymaster: requireAddress('OXIDE_ACCOUNT_PAYMASTER'),
    signer: privateKeyToAccount(requireHex32('OXIDE_ACCOUNT_PAYMASTER_SIGNER_PRIVATE_KEY') as Hex),
    policy: {
      accountRegistry: requireAddress('OXIDE_ACCOUNT_REGISTRY'),
      maxCallsPerOp: parseInt(optionalEnv('OXIDE_ACCOUNT_PAYMASTER_MAX_CALLS_PER_OP') ?? '4', 10),
    },
    validityWindowSeconds: parseInt(optionalEnv('OXIDE_ACCOUNT_PAYMASTER_VALIDITY_WINDOW_SECONDS') ?? '3600', 10),
    verificationGasLimit: BigInt(optionalEnv('OXIDE_ACCOUNT_PAYMASTER_VERIFICATION_GAS_LIMIT') ?? '100000'),
    postOpGasLimit: BigInt(optionalEnv('OXIDE_ACCOUNT_PAYMASTER_POSTOP_GAS_LIMIT') ?? '50000'),
  });
}
