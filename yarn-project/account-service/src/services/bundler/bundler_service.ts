import { createLogger } from '@aztec/foundation/log';

import {
  type PackedUserOperation,
  type R1KeyArg,
  deployAccount,
  handleOps,
  isUpgraded,
  predictAccountAddress,
  upgradeToR1,
} from '@oxide/l1-contracts';

import type { Router } from 'express';
import type { Address, Hex, PublicClient, WalletClient } from 'viem';

import { makePublicClient, makeWalletClient } from '../../clients.js';
import { ENTRY_POINT } from '../../entrypoint.js';
import { HttpError } from '../../errors.js';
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
   * Deploys the account if needed, then relays the bootstrap-signed handover to the first r1 key.
   */
  async bootstrap(
    bootstrap: Address,
    r1Key: R1KeyArg,
    metadata: Hex,
    upgradeSignature: Hex,
  ): Promise<{ account: Address; deployed: boolean; deployTxHash?: Hex; upgradeTxHash: Hex }> {
    const account = await predictAccountAddress(this.publicClient, this.config.factory, bootstrap);
    let deployed = false;
    let deployTxHash: Hex | undefined;
    const code = await this.publicClient.getCode({ address: account });
    if (!code || code === '0x') {
      const deploy = await deployAccount(this.walletClient, this.publicClient, this.config.factory, bootstrap, {
        waitForReceipt: true,
      });
      deployTxHash = deploy.txHash;
      deployed = true;
    } else if (await isUpgraded(this.publicClient, account)) {
      throw new HttpError(409, 'account already upgraded');
    }
    const { txHash: upgradeTxHash } = await upgradeToR1(
      this.walletClient,
      this.publicClient,
      account,
      r1Key,
      metadata,
      upgradeSignature,
    );
    this.log.info(`bootstrapped ${account} (deployed=${deployed})`);
    return { account, deployed, deployTxHash, upgradeTxHash };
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
