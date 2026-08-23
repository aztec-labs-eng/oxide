import { buildNameClaimTypedData } from '@oxide/l1-contracts';

import type { Router } from 'express';
import { randomBytes } from 'node:crypto';
import type { Address, Hex } from 'viem';

import { HttpError } from '../../errors.js';
import type { SubService } from '../../subservice.js';
import type { DomainConfig } from './config.js';
import { domainRouter } from './router.js';

/** A service that signs domain-owner NameClaim authorizations for the L1 registry contract. */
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
    return {
      accountRegistry: this.config.accountRegistry,
      domainOwner: this.config.domainOwner.address,
      canSignNameClaims: this.config.domainOwner.signer !== undefined,
    };
  }

  /**
   * Signs a domain-owner NameClaim authorizing `userAddress` to claim `nameHash`. Where the owner is
   * external its own service issues the claim, so this deployment refuses rather than signing something
   * the registry would reject.
   */
  async signName(nameHash: Hex, userAddress: Address): Promise<{ signature: Hex; nonce: bigint; deadline: bigint }> {
    const { signer, address } = this.config.domainOwner;
    if (!signer) {
      throw new HttpError(
        501,
        `this deployment holds no key for domain owner ${address} — its owner issues its own name claims`,
      );
    }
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
    const signature = await signer.signTypedData(typedData);
    return { signature, nonce, deadline };
  }
}
