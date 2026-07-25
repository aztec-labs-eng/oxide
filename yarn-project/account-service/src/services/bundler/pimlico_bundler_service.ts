import type { PackedUserOperation } from '@oxide/l1-contracts';

import type { Router } from 'express';
import type { Hex } from 'viem';

import { ENTRY_POINT } from '../../entrypoint.js';
import { PimlicoClient, type PimlicoConfig } from '../../pimlico_client.js';
import type { BundlerService, UserOpReceipt } from './bundler_service.js';
import { bundlerRouter } from './router.js';

export type PimlicoBundlerConfig = {
  chainId: number;
  l1RpcUrl: string;
  pimlico: PimlicoConfig;
};

/** Bundles UserOps through Pimlico's hosted bundler. */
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
    return { entryPoint: ENTRY_POINT, mode: 'pimlico' };
  }

  async bundle(op: PackedUserOperation): Promise<{ userOpHash: Hex }> {
    return { userOpHash: await this.pimlico.sendUserOperation(op) };
  }

  getReceipt(userOpHash: Hex): Promise<UserOpReceipt | null> {
    return this.pimlico.getUserOperationReceipt(userOpHash);
  }
}
