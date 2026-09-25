import type { PackedUserOperation } from '@oxide/l1-contracts';

import { type Hex, nonceManager } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { requireEnv, requireHex32, requireNumber } from '../../env.js';
import { loadPimlicoConfig } from '../../pimlico_client.js';
import type { SubService } from '../../sub_service.js';
import { PimlicoBundlerService } from './pimlico_bundler_service.js';
import { SelfBundlerService } from './self_bundler_service.js';

/** A UserOp's inclusion receipt. `success` is the op's execution outcome (the EntryPoint swallows op reverts). */
export type UserOpReceipt = { txHash: Hex; success: boolean };

/** Broadcasts user operations. Both implementations speak in userOpHashes; `getReceipt` maps one to its L1 tx. */
export interface BundlerService extends SubService {
  getInfo(): Record<string, unknown>;
  bundle(op: PackedUserOperation): Promise<{ userOpHash: Hex }>;
  getReceipt(userOpHash: Hex): Promise<UserOpReceipt | null>;
}

/** Boot-time mode switch: Pimlico's bundler when `OXIDE_ACCOUNT_PIMLICO_API_KEY` is set, else self-bundling. */
export function createBundlerService(): BundlerService {
  const chainId = requireNumber('OXIDE_ACCOUNT_CHAIN_ID');
  const l1RpcUrl = requireEnv('OXIDE_ACCOUNT_L1_RPC_URL');
  const pimlico = loadPimlicoConfig(chainId);
  if (pimlico) {
    return PimlicoBundlerService.create({ chainId, l1RpcUrl, pimlico });
  }
  return SelfBundlerService.create({
    chainId,
    l1RpcUrl,
    account: privateKeyToAccount(requireHex32('OXIDE_ACCOUNT_BUNDLER_PRIVATE_KEY'), { nonceManager }),
  });
}
