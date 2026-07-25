import { buildNameClaimTypedData } from '@oxide/l1-contracts';

import type { Router } from 'express';
import { randomBytes } from 'node:crypto';
import type { Address, Hex } from 'viem';

import type { SubService } from '../../subservice.js';
import type { DomainConfig } from './config.js';
import { domainRouter } from './router.js';

/**
 * Service that signs domain-owner NameClaim authorizations for the L1 AccountRegistry contract to verify.
 *
 * Test-only: it authorizes any `(nameHash, userAddress)` it is asked to, with no ownership or eligibility check.
 */
export class DomainSignerService implements SubService {
  readonly name = 'domain';

  private constructor(private readonly config: DomainConfig) {}

  static create(config: DomainConfig): DomainSignerService {
    return new DomainSignerService(config);
  }

  getRouter(): Router {
    return domainRouter(this);
  }

  getInfo(): Record<string, unknown> {
    return { accountRegistry: this.config.accountRegistry, domainOwner: this.config.domainOwner.address };
  }

  /** Signs a domain-owner NameClaim authorizing `userAddress` to claim `nameHash`. */
  async signName(nameHash: Hex, userAddress: Address): Promise<{ signature: Hex; nonce: bigint; deadline: bigint }> {
    const nonce = BigInt(`0x${randomBytes(32).toString('hex')}`);
    const deadline = BigInt(Math.floor(Date.now() / 1000) + this.config.validityWindowSeconds);
    const typedData = buildNameClaimTypedData({
      chainId: this.config.chainId,
      accountRegistry: this.config.accountRegistry,
      nameHash,
      userAddress,
      nonce,
      deadline,
    });
    const signature = await this.config.domainOwner.signTypedData(typedData);
    return { signature, nonce, deadline };
  }
}
