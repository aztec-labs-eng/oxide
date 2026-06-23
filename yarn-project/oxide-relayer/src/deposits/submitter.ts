import { EthAddress } from '@aztec/aztec.js/addresses';
import type { ExtendedViemWalletClient, ViemPublicClient } from '@aztec/ethereum/types';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { DateProvider } from '@aztec/foundation/timer';

import { OxideTestERC20Abi } from '@oxide/l1-contracts';

import type { Hex } from 'viem';

import type { DepositSubmissionConfig } from '../cli/config.js';
import type { KnownSIPA, PendingSIPASweep, PendingSIPASweepReason, StateStore, TxAttempt } from '../state/types.js';
import { isContractDeployed } from './multicall.js';
import { estimateDepositReward, evaluateProfit } from './profitability.js';
import type { ResolverRegistryReader } from './resolver_registry.js';
import { type SweepCall, buildSweepCall } from './sweep_calldata.js';

/** `IDepositPool.rollupVersion()`; sweeps revalidate the pool still pins the SIPA's rollup version. */
const DepositPoolAbi = [
  { type: 'function', name: 'rollupVersion', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint32' }] },
] as const;

export interface DepositSweepSubmitterDeps {
  publicClient: ViemPublicClient;
  /** Wallet client for signing/broadcasting. Undefined when submission is disabled (read-only). */
  walletClient?: ExtendedViemWalletClient;
  store: StateStore;
  resolverReader: ResolverRegistryReader;
  registry: EthAddress;
  /** Supported token swept from SIPAs (the Portal underlying). */
  token: EthAddress;
  chainId: bigint;
  config: DepositSubmissionConfig;
  logger?: Logger;
  /** Injectable clock for deterministic backoff in tests. */
  dateProvider?: DateProvider;
}

/** Per-poll outcome counts, mostly for tests and logging. */
export interface SweepRunSummary {
  confirmed: number;
  submitted: number;
  deleted: number;
  deferred: number;
}

/**
 * Pulls due `PendingSIPASweep` targets, revalidates them against chain state, and sweeps the profitable
 * ones. An undeployed SIPA is deployed and swept atomically through Multicall3; a deployed one is swept
 * directly. Submission is nonce-managed so multiple sweeps pipeline into one L1 slot; receipts are
 * reconciled on a later poll. With no wallet client the loop runs read-only (simulate + profitability,
 * no broadcast).
 */
export class DepositSweepSubmitter {
  private readonly log: Logger;
  private readonly dateProvider: DateProvider;

  constructor(private readonly deps: DepositSweepSubmitterDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:deposit-submitter');
    this.dateProvider = deps.dateProvider ?? new DateProvider();
  }

  async runOnce(): Promise<SweepRunSummary> {
    const summary: SweepRunSummary = { confirmed: 0, submitted: 0, deleted: 0, deferred: 0 };
    const due = await this.deps.store.listPendingSIPASweeps({ dueAt: this.now() });
    if (due.length === 0) {
      return summary;
    }

    const pools = await this.deps.resolverReader.inScopePools();
    for (const target of due) {
      await this.processTarget(target, pools, summary);
    }
    return summary;
  }

  private async processTarget(
    target: PendingSIPASweep,
    pools: Awaited<ReturnType<ResolverRegistryReader['inScopePools']>>,
    summary: SweepRunSummary,
  ): Promise<void> {
    const known = await this.deps.store.getKnownSIPA(target.depositAddress);
    if (!known) {
      await this.deleteTarget(target);
      summary.deleted++;
      return;
    }

    const jobId = this.jobId(target);

    // Reconcile an in-flight attempt before considering a fresh send.
    const pending = await this.pendingAttempt(jobId);
    if (pending) {
      await this.reconcile(target, pending, summary);
      return;
    }

    const balance = await this.readBalance(target.depositAddress);
    if (balance === 0n) {
      await this.deleteTarget(target);
      summary.deleted++;
      return;
    }

    if (!pools.match(known.depositPool, known.depositFeeStore).inScope) {
      await this.defer(target, undefined, summary);
      return;
    }

    if (!(await this.rollupVersionMatches(known))) {
      await this.defer(target, undefined, summary);
      return;
    }

    const deployed = await isContractDeployed(this.deps.publicClient, target.depositAddress);
    const call = this.buildCall(known, target, deployed);
    const sender = this.senderAddress();

    let gasLimit: bigint;
    try {
      gasLimit = await this.estimateGas(call, sender);
    } catch {
      // Re-read: a concurrent sweep draining the balance is terminal; anything else is transient.
      if ((await this.readBalance(target.depositAddress)) === 0n) {
        await this.deleteTarget(target);
        summary.deleted++;
      } else {
        await this.defer(target, undefined, summary);
      }
      return;
    }

    gasLimit = this.applyGasSafety(gasLimit);
    const fees = await this.deps.publicClient.estimateFeesPerGas();
    const maxFeePerGas = fees.maxFeePerGas;
    const maxPriorityFeePerGas = fees.maxPriorityFeePerGas;

    const { reward } = estimateDepositReward(this.deps.token);
    const profit = evaluateProfit({
      reward,
      gasLimit,
      maxFeePerGas,
      minProfit: this.deps.config.minProfit,
      allowUnprofitable: this.deps.config.allowUnprofitable,
      maxFeePerGasCap: this.deps.config.maxFeePerGas,
    });
    if (!profit.ok) {
      await this.defer(target, profit.reason, summary);
      return;
    }

    if (!this.deps.walletClient) {
      // Read-only: we simulated and evaluated profitability but must not broadcast.
      await this.defer(target, undefined, summary);
      return;
    }

    await this.broadcast(target, jobId, call, gasLimit, maxFeePerGas, maxPriorityFeePerGas, summary);
  }

  private async broadcast(
    target: PendingSIPASweep,
    jobId: string,
    call: SweepCall,
    gasLimit: bigint,
    maxFeePerGas: bigint,
    maxPriorityFeePerGas: bigint,
    summary: SweepRunSummary,
  ): Promise<void> {
    const wallet = this.deps.walletClient!;
    try {
      // prepareTransactionRequest consumes the next nonce via the account's nonce manager, so
      // sends pipeline without awaiting receipts.
      const request = await wallet.prepareTransactionRequest({
        to: call.to,
        data: call.data,
        gas: gasLimit,
        maxFeePerGas,
        maxPriorityFeePerGas,
      } as Parameters<ExtendedViemWalletClient['prepareTransactionRequest']>[0]);
      const serialized = await wallet.signTransaction(
        request as Parameters<ExtendedViemWalletClient['signTransaction']>[0],
      );
      const txHash = await wallet.sendRawTransaction({ serializedTransaction: serialized });

      await this.deps.store.upsertTxAttempt({
        jobKind: 'deposit',
        jobId,
        txHash,
        nonce: Number((request as { nonce: number }).nonce),
        maxFeePerGas,
        maxPriorityFeePerGas,
        submittedAt: this.now(),
        status: 'pending',
      });
      summary.submitted++;
      // Back off so the tx has time to confirm before the next reconcile.
      await this.defer(target, undefined, summary, { countDeferred: false });
    } catch (err) {
      this.log.warn(`sweep broadcast failed for ${target.depositAddress}: ${errMessage(err)}; resetting nonce manager`);
      wallet.account.nonceManager?.reset({ address: wallet.account.address, chainId: Number(this.deps.chainId) });
      await this.defer(target, undefined, summary);
    }
  }

  private async reconcile(target: PendingSIPASweep, attempt: TxAttempt, summary: SweepRunSummary): Promise<void> {
    const receipt = await this.deps.publicClient
      .getTransactionReceipt({ hash: attempt.txHash as Hex })
      .catch(() => undefined);

    if (!receipt) {
      // Still in the mempool: leave the attempt pending and wait.
      await this.defer(target, undefined, summary, { countDeferred: false });
      return;
    }

    if (receipt.status === 'success') {
      await this.deps.store.upsertTxAttempt({ ...attempt, status: 'confirmed', updatedAt: this.now() });
      await this.deleteTarget(target);
      summary.confirmed++;
      summary.deleted++;
      return;
    }

    await this.deps.store.upsertTxAttempt({ ...attempt, status: 'reverted', updatedAt: this.now() });
    if (this.deps.walletClient) {
      const wallet = this.deps.walletClient;
      wallet.account.nonceManager?.reset({ address: wallet.account.address, chainId: Number(this.deps.chainId) });
    }
    await this.defer(target, undefined, summary);
  }

  /** Latest in-flight (pending) attempt for the job, if any. */
  private async pendingAttempt(jobId: string): Promise<TxAttempt | undefined> {
    const attempts = await this.deps.store.listTxAttempts({ jobKind: 'deposit', jobId });
    const pending = attempts.filter(a => a.status === 'pending');
    return pending.length > 0 ? pending[pending.length - 1] : undefined;
  }

  private buildCall(known: KnownSIPA, target: PendingSIPASweep, deployed: boolean): SweepCall {
    return buildSweepCall({
      deployed,
      registry: this.deps.registry,
      sipa: target.depositAddress,
      multicall3: this.deps.config.multicall3Address,
      deployArgs: {
        recipientHash: known.recipientHash as Hex,
        recoveryAddress: known.recoveryAddress.toString(),
        rollupVersion: known.rollupVersion,
        depositPool: known.depositPool.toString(),
        depositFeeStore: known.depositFeeStore.toString(),
      },
      sweepArgs: {
        token: target.token.toString(),
        relayer: this.relayerAddress().toString(),
        subsidyManager: this.subsidyManagerAddress().toString(),
      },
    });
  }

  private async estimateGas(call: SweepCall, sender: EthAddress): Promise<bigint> {
    return await this.deps.publicClient.estimateGas({
      account: sender.toString(),
      to: call.to,
      data: call.data,
    });
  }

  private applyGasSafety(gas: bigint): bigint {
    const scaled = Math.round(this.deps.config.gasSafetyMultiplier * 1000);
    return (gas * BigInt(scaled)) / 1000n;
  }

  private async rollupVersionMatches(known: KnownSIPA): Promise<boolean> {
    const onchain = await this.deps.publicClient.readContract({
      address: known.depositPool.toString(),
      abi: DepositPoolAbi,
      functionName: 'rollupVersion',
    });
    return BigInt(onchain) === known.rollupVersion;
  }

  private async readBalance(depositAddress: EthAddress): Promise<bigint> {
    return (await this.deps.publicClient.readContract({
      address: this.deps.token.toString(),
      abi: OxideTestERC20Abi,
      functionName: 'balanceOf',
      args: [depositAddress.toString()],
    })) as bigint;
  }

  private async deleteTarget(target: PendingSIPASweep): Promise<void> {
    await this.deps.store.deletePendingSIPASweepsForTarget({
      depositAddress: target.depositAddress,
      token: target.token,
    });
  }

  private async defer(
    target: PendingSIPASweep,
    reason: PendingSIPASweepReason | undefined,
    summary: SweepRunSummary,
    opts: { countDeferred?: boolean } = {},
  ): Promise<void> {
    const now = this.now();
    await this.deps.store.updatePendingSIPASweepRetry(
      { depositAddress: target.depositAddress, token: target.token },
      {
        lastCheckedAt: now,
        nextCheckAt: new Date(now.getTime() + this.deps.config.retryBackoffMs),
        lastReason: reason,
      },
    );
    if (opts.countDeferred !== false) {
      summary.deferred++;
    }
  }

  private senderAddress(): EthAddress {
    if (this.deps.walletClient) {
      return EthAddress.fromString(this.deps.walletClient.account.address);
    }
    return this.relayerAddress();
  }

  private relayerAddress(): EthAddress {
    if (this.deps.config.rewardReceiver) {
      return this.deps.config.rewardReceiver;
    }
    if (this.deps.walletClient) {
      return EthAddress.fromString(this.deps.walletClient.account.address);
    }
    return EthAddress.ZERO;
  }

  private subsidyManagerAddress(): EthAddress {
    // Bare deposit pool ignores the subsidy manager, so a read-only run without one simulates against zero.
    return this.deps.config.subsidyManager ?? EthAddress.ZERO;
  }

  private jobId(target: PendingSIPASweep): string {
    return `${this.deps.chainId}:${target.depositAddress.toString()}:${target.token.toString()}`;
  }

  private now(): Date {
    return this.dateProvider.nowAsDate();
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
