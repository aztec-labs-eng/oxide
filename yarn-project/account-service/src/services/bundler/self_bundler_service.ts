import { createLogger } from '@aztec-labs/foundation/log';

import {
  CANONICAL_ENTRY_POINT_V08,
  EntryPointAbi,
  type PackedUserOperation,
  getUserOpHash,
  handleOps,
} from '@oxide/l1-contracts';

import type { Router } from 'express';
import {
  type Hex,
  type LocalAccount,
  type PublicClient,
  TransactionReceiptNotFoundError,
  type WalletClient,
  parseEventLogs,
} from 'viem';

import { makePublicClient, makeWalletClient } from '../../clients.js';
import type { BundlerService, UserOpReceipt } from './bundler_service.js';
import { bundlerRouter } from './router.js';

export type SelfBundlerConfig = {
  chainId: number;
  l1RpcUrl: string;
  /** EOA that submits `handleOps` and receives the gas refund. */
  account: LocalAccount;
};

/** Self-bundles UserOps through the EntryPoint from a funded EOA. */
export class SelfBundlerService implements BundlerService {
  readonly name = 'bundler';

  /** userOpHash → the handleOps tx that carried it. In-memory: receipts of ops bundled by this instance. */
  private readonly submitted = new Map<Hex, Hex>();

  private constructor(
    private readonly config: SelfBundlerConfig,
    private readonly publicClient: PublicClient,
    private readonly walletClient: WalletClient,
    private readonly log = createLogger('oxide:account-service:bundler'),
  ) {}

  static create(config: SelfBundlerConfig): SelfBundlerService {
    return new SelfBundlerService(
      config,
      makePublicClient(config.chainId, config.l1RpcUrl),
      makeWalletClient(config.chainId, config.l1RpcUrl, config.account),
    );
  }

  getRouter(): Router {
    return bundlerRouter(this);
  }

  getInfo(): Record<string, unknown> {
    return {
      entryPoint: CANONICAL_ENTRY_POINT_V08,
      mode: 'self',
      account: this.config.account.address,
    };
  }

  async bundle(op: PackedUserOperation): Promise<{ userOpHash: Hex }> {
    const userOpHash = await getUserOpHash(this.publicClient, CANONICAL_ENTRY_POINT_V08, op);
    const { txHash } = await handleOps(
      this.walletClient,
      this.publicClient,
      CANONICAL_ENTRY_POINT_V08,
      [op],
      this.config.account.address,
    );
    this.submitted.set(userOpHash, txHash);
    this.log.info(`bundled UserOp ${userOpHash} for ${op.sender} (${txHash})`);
    return { userOpHash };
  }

  async getReceipt(userOpHash: Hex): Promise<UserOpReceipt | null> {
    const txHash = this.submitted.get(userOpHash);
    if (!txHash) {
      return null;
    }
    let receipt;
    try {
      receipt = await this.publicClient.getTransactionReceipt({ hash: txHash });
    } catch (err) {
      if (err instanceof TransactionReceiptNotFoundError) {
        return null;
      }
      throw err;
    }
    // A reverted handleOps tx means the op never validated; otherwise the op's outcome is in its
    // UserOperationEvent (the EntryPoint swallows execution reverts, so the tx alone can't tell).
    if (receipt.status !== 'success') {
      return { txHash, success: false };
    }
    const events = parseEventLogs({ abi: EntryPointAbi, eventName: 'UserOperationEvent', logs: receipt.logs });
    const event = events.find(e => e.args.userOpHash.toLowerCase() === userOpHash.toLowerCase());
    return { txHash, success: event?.args.success ?? false };
  }
}
