import {
  type PackedUserOperation,
  encodeOxidePaymasterData,
  getPaymasterHash,
  getUserOpHash,
  packPaymasterAndData,
} from '@oxide/l1-contracts';

import type { Router } from 'express';
import type { Hex, PublicClient } from 'viem';

import { makePublicClient } from '../../clients.js';
import { ENTRY_POINT } from '../../entrypoint.js';
import type { SubService } from '../../subservice.js';
import type { PaymasterConfig } from './config.js';
import { paymasterRouter } from './router.js';

/** Signs sponsorships for the L1 paymaster contract to verify. Read-only on chain; never submits. */
export class PaymasterService implements SubService {
  readonly name = 'paymaster';

  private constructor(
    private readonly config: PaymasterConfig,
    private readonly publicClient: PublicClient,
  ) {}

  static create(config: PaymasterConfig): PaymasterService {
    return new PaymasterService(config, makePublicClient(config.chainId, config.l1RpcUrl));
  }

  getRouter(): Router {
    return paymasterRouter(this);
  }

  getInfo(): Record<string, unknown> {
    return { paymaster: this.config.paymaster, entryPoint: ENTRY_POINT, signer: this.config.signer.address };
  }

  async sponsor(
    op: PackedUserOperation,
  ): Promise<{ userOp: PackedUserOperation; userOpHash: Hex; validUntil: bigint; validAfter: bigint }> {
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
    const userOp: PackedUserOperation = { ...op, paymasterAndData, signature: '0x' };
    const userOpHash = await getUserOpHash(this.publicClient, ENTRY_POINT, userOp);
    return { userOp, userOpHash, validUntil, validAfter };
  }
}
