import { createLogger } from '@aztec/foundation/log';

import { type PackedUserOperation, deployAccount, handleOps, predictAccountAddressLocally } from '@oxide/l1-contracts';

import type { Router } from 'express';
import type { Address, Hex, PublicClient, WalletClient } from 'viem';

import { makePublicClient, makeWalletClient } from '../../clients.js';
import { ENTRY_POINT } from '../../entrypoint.js';
import type { SubService } from '../../subservice.js';
import type { BundlerConfig } from './config.js';
import { bundlerRouter } from './router.js';

/**
 * Broadcasts user operations.
 */
export class BundlerService implements SubService {
  readonly name = 'bundler';

  private constructor(
    private readonly config: BundlerConfig,
    private readonly publicClient: PublicClient,
    private readonly walletClient: WalletClient,
    private readonly log = createLogger('oxide:account-service:bundler'),
  ) {}

  static create(config: BundlerConfig): BundlerService {
    return new BundlerService(
      config,
      makePublicClient(config.chainId, config.l1RpcUrl),
      makeWalletClient(config.chainId, config.l1RpcUrl, config.account),
    );
  }

  getRouter(): Router {
    return bundlerRouter(this);
  }

  getInfo(): Record<string, unknown> {
    return { factory: this.config.factory, entryPoint: ENTRY_POINT, account: this.config.account.address };
  }

  /**
   * Deploys the bootstrap key's account at its deterministic address.
   */
  async deploy(bootstrap: Address): Promise<{ account: Address; deployed: boolean; deployTxHash?: Hex }> {
    const account = predictAccountAddressLocally(this.config.factory, bootstrap);
    const code = await this.publicClient.getCode({ address: account });
    if (code && code !== '0x') {
      return { account, deployed: false };
    }
    const { txHash: deployTxHash } = await deployAccount(
      this.walletClient,
      this.publicClient,
      this.config.factory,
      bootstrap,
    );
    this.log.info(`deploying account ${account} for ${bootstrap} (${deployTxHash})`);
    return { account, deployed: true, deployTxHash };
  }

  /** Bundles a fully-signed UserOp through the EntryPoint, refunding gas to `account`. */
  async bundle(op: PackedUserOperation): Promise<{ txHash: Hex }> {
    const { txHash } = await handleOps(
      this.walletClient,
      this.publicClient,
      ENTRY_POINT,
      [op],
      this.config.account.address,
    );
    this.log.info(`bundled UserOp for ${op.sender} (${txHash})`);
    return { txHash };
  }
}
