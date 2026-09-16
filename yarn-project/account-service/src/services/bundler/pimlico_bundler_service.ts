import type { PackedUserOperation } from '@oxide/l1-contracts';
import { CANONICAL_ENTRY_POINT_V08 } from '@oxide/l1-contracts';

import type { Router } from 'express';
import type { Hex } from 'viem';

import { PimlicoClient, type PimlicoConfig } from '../../pimlico_client.js';
import type { BundlerService, UserOpReceipt } from './bundler_service.js';
import { bundlerRouter } from './router.js';

export type PimlicoBundlerConfig = {
  chainId: number;
  l1RpcUrl: string;
  pimlico: PimlicoConfig;
};

/** Bundles UserOps through Pimlico's bundler. */
export class PimlicoBundlerService implements BundlerService {
  readonly name = 'bundler';

  private constructor(
    private readonly config: PimlicoBundlerConfig,
    private readonly pimlico: PimlicoClient,
  ) {}

  static create(config: PimlicoBundlerConfig): PimlicoBundlerService {
    return new PimlicoBundlerService(config, new PimlicoClient(config.pimlico));
  }

  getRouter(): Router {
    return bundlerRouter(this);
  }

  getInfo(): Record<string, unknown> {
    return { entryPoint: CANONICAL_ENTRY_POINT_V08, mode: 'pimlico' };
  }

  async bundle(op: PackedUserOperation): Promise<{ userOpHash: Hex }> {
    return { userOpHash: await this.pimlico.sendUserOperation(op) };
  }

  getReceipt(userOpHash: Hex): Promise<UserOpReceipt | null> {
    return this.pimlico.getUserOperationReceipt(userOpHash);
  }
}
