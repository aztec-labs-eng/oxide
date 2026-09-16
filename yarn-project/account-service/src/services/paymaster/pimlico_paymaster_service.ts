import type { PackedUserOperation } from '@oxide/l1-contracts';
import { CANONICAL_ENTRY_POINT_V08 } from '@oxide/l1-contracts';

import type { Router } from 'express';

import { PimlicoClient, type PimlicoConfig } from '../../pimlico_client.js';
import type { PaymasterService, Sponsorship } from './paymaster_service.js';
import { paymasterRouter } from './router.js';

export type PimlicoPaymasterConfig = {
  pimlico: PimlicoConfig;
};

/** Sponsors ops through Pimlico's verifying paymaster, which also re-prices the op's gas. */
export class PimlicoPaymasterService implements PaymasterService {
  readonly name = 'paymaster';

  private constructor(private readonly pimlico: PimlicoClient) {}

  static create(config: PimlicoPaymasterConfig): PimlicoPaymasterService {
    return new PimlicoPaymasterService(new PimlicoClient(config.pimlico));
  }

  getRouter(): Router {
    return paymasterRouter(this);
  }

  getInfo(): Record<string, unknown> {
    return { entryPoint: CANONICAL_ENTRY_POINT_V08, mode: 'pimlico' };
  }

  /** Validity is embedded in Pimlico's paymasterData; it is not surfaced, so 0/0 here. */
  async sponsor(op: PackedUserOperation): Promise<Sponsorship> {
    return { ...(await this.pimlico.sponsorUserOperation(op)), validUntil: 0n, validAfter: 0n };
  }
}
