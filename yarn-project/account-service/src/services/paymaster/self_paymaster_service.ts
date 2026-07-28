import {
  type PackedUserOperation,
  encodeOxidePaymasterData,
  getPaymasterHash,
  packPaymasterAndData,
} from '@oxide/l1-contracts';

import type { Router } from 'express';
import type { Address, LocalAccount, PublicClient } from 'viem';

import { makePublicClient } from '../../clients.js';
import { ENTRY_POINT } from '../../entrypoint.js';
import type { PaymasterService, Sponsorship } from './paymaster_service.js';
import { paymasterRouter } from './router.js';
import { type SponsorshipPolicy, assertSponsorable } from './sponsorship_policy.js';

export type SelfPaymasterConfig = {
  chainId: number;
  l1RpcUrl: string;
  /** Verifying paymaster that trusts the `signer` key. */
  paymaster: Address;
  /** Signs paymaster sponsorships. */
  signer: LocalAccount;
  /** What the signer is willing to pay for. */
  policy: SponsorshipPolicy;
  /** Seconds a sponsorship stays valid; its `validUntil` is now + this. */
  validityWindowSeconds: number;
  /** Gas the EntryPoint allots to the paymaster's validate/postOp hooks */
  verificationGasLimit: bigint;
  postOpGasLimit: bigint;
};

/** Signs sponsorships for our own verifying paymaster contract. */
export class SelfPaymasterService implements PaymasterService {
  readonly name = 'paymaster';

  private constructor(
    private readonly config: SelfPaymasterConfig,
    private readonly publicClient: PublicClient,
  ) {}

  static create(config: SelfPaymasterConfig): SelfPaymasterService {
    return new SelfPaymasterService(config, makePublicClient(config.chainId, config.l1RpcUrl));
  }

  getRouter(): Router {
    return paymasterRouter(this);
  }

  getInfo(): Record<string, unknown> {
    return {
      entryPoint: ENTRY_POINT,
      mode: 'self',
      paymaster: this.config.paymaster,
      signer: this.config.signer.address,
    };
  }

  /** The paymaster hash binds the op's gas fields, so they are echoed as part of the sponsorship. */
  async sponsor(op: PackedUserOperation): Promise<Sponsorship> {
    assertSponsorable(op, this.config.policy);
    const { paymaster, verificationGasLimit, postOpGasLimit } = this.config;
    const validAfter = 0n;
    const validUntil = BigInt(Math.floor(Date.now() / 1000) + this.config.validityWindowSeconds);

    const unsignedPaymasterAndData = packPaymasterAndData(
      paymaster,
      verificationGasLimit,
      postOpGasLimit,
      encodeOxidePaymasterData(validUntil, validAfter),
    );
    const hash = await getPaymasterHash(
      this.publicClient,
      paymaster,
      { ...op, paymasterAndData: unsignedPaymasterAndData, signature: '0x' },
      validUntil,
      validAfter,
    );
    const sponsorSig = await this.config.signer.signMessage({ message: { raw: hash } });
    const paymasterAndData = packPaymasterAndData(
      paymaster,
      verificationGasLimit,
      postOpGasLimit,
      encodeOxidePaymasterData(validUntil, validAfter, sponsorSig),
    );
    return {
      accountGasLimits: op.accountGasLimits,
      preVerificationGas: op.preVerificationGas,
      gasFees: op.gasFees,
      paymasterAndData,
      validUntil,
      validAfter,
    };
  }
}
