import { type DomainAuthArg, signDomainAuth } from '@oxide/l1-contracts';

import type { Router } from 'express';
import { randomBytes } from 'node:crypto';
import type { Address, Hex } from 'viem';

import type { SubService } from '../../sub_service.js';
import type { DomainConfig } from './domain_config.js';
import { domainRouter } from './router.js';

/** A service that signs domain-owner NameClaim authorizations for the L1 NameRegistry. */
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
    return { nameRegistry: this.config.nameRegistry, domainOwner: this.config.domainOwner.address };
  }

  /**
   * Signs a domain-owner NameClaim authorizing `userAddress` to claim `nameHash`
   */
  signName(nameHash: Hex, userAddress: Address): Promise<DomainAuthArg> {
    return signDomainAuth(this.config.domainOwner, {
      chainId: this.config.chainId,
      nameRegistry: this.config.nameRegistry,
      nameHash,
      userAddress,
      nonce: BigInt(`0x${randomBytes(32).toString('hex')}`),
      deadline: BigInt(Math.floor(Date.now() / 1000) + this.config.validityWindowSeconds),
    });
  }
}
