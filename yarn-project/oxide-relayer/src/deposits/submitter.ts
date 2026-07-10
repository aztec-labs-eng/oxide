import { EthAddress } from '@aztec/aztec.js/addresses';
import { type IL1TxStore, type L1TxState, TerminalTxUtilsState, TxUtilsState } from '@aztec/ethereum/l1-tx-utils';
import type { ViemPublicClient } from '@aztec/ethereum/types';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { DateProvider } from '@aztec/foundation/timer';

import { TestERC20Abi } from '@oxide/l1-contracts';

import type { PriceOracle } from '@atlatl/atlatl-js/withdrawal_processor';

import type { DepositSubmissionConfig } from '../cli/config.js';
import type { RelayerL1TxUtils } from '../l1_tx_utils.js';
import type { DepositTxLink, KnownSIPA, PendingSIPASweep, PendingSIPASweepReason, StateStore } from '../state/types.js';
import { isContractDeployed } from './multicall.js';
import { type ProfitEvaluation, estimateDepositReward, evaluateProfit } from './profitability.js';
import type { ResolverRegistryReader } from './resolver_registry.js';
import { type SweepCall, buildSweepCall } from './sweep_calldata.js';

/** `IDepositPool.rollupVersion()`; sweeps revalidate the pool still pins the SIPA's rollup version. */
const DepositPoolAbi = [
  { type: 'function', name: 'rollupVersion', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint32' }] },
] as const;

export interface DepositSweepSubmitterDeps {
  publicClient: ViemPublicClient;
  /** Shared L1TxUtils for sweep submission; undefined runs the submitter read-only. */
  l1TxUtils?: RelayerL1TxUtils;
  l1TxStore?: IL1TxStore;
  store: StateStore;
  resolverReader: ResolverRegistryReader;
  registry: EthAddress;
  portal: EthAddress;
  /** Supported token swept from SIPAs (the Portal underlying). */
  token: EthAddress;
  priceOracle: PriceOracle;
  chainId: bigint;
  config: DepositSubmissionConfig;
  isCompliant?: (input: { sipa: EthAddress; recoveryAddress: EthAddress }) => boolean | Promise<boolean>;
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
 * Polls due sweep targets, revalidates, and submits profitable sweeps. Undeployed
 * SIPAs go through Multicall3; deployed ones are swept directly.
 */
export class DepositSweepSubmitter {
  private readonly log: Logger;
  private readonly dateProvider: DateProvider;

  constructor(private readonly deps: DepositSweepSubmitterDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:deposit-submitter');
    this.dateProvider = deps.dateProvider ?? new DateProvider();
    if ((deps.l1TxUtils === undefined) !== (deps.l1TxStore === undefined)) {
      throw new Error('DepositSweepSubmitter requires l1TxUtils and l1TxStore to be supplied together');
    }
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
    const known = await this.deps.store.getKnownSIPA(target.sipa);
    if (!known) {
      await this.deleteTarget(target);
      summary.deleted++;
      return;
    }

    // Reconcile an in-flight tx before considering a fresh send.
    const link = await this.deps.store.getDepositTxLink({
      sipa: target.sipa,
      token: target.token,
    });
    if (link) {
      const handled = await this.reconcile(target, link, summary);
      if (handled) {
        return;
      }
      // Link cleared (terminal failure or stale): fall through to a fresh evaluation.
    }

    const balance = await this.readBalance(target.sipa);
    if (balance === 0n) {
      await this.deleteTarget(target);
      summary.deleted++;
      return;
    }

    if (this.deps.isCompliant) {
      let compliant: boolean;
      try {
        compliant = await this.deps.isCompliant({ sipa: target.sipa, recoveryAddress: known.recoveryAddress });
      } catch (err) {
        this.log.warn(`compliance check failed for ${target.sipa}; deferring: ${errMessage(err)}`);
        await this.defer(target, 'screening_error', summary);
        return;
      }
      if (!compliant) {
        this.log.warn(`blocking non-compliant SIPA ${target.sipa}`);
        await this.deps.store.blockSIPA(target.sipa, 'non_compliant');
        summary.deleted++;
        return;
      }
    }

    if (!pools.match(known.depositPool, known.depositFeeStore).inScope) {
      await this.defer(target, undefined, summary);
      return;
    }

    if (!(await this.rollupVersionMatches(known))) {
      await this.defer(target, undefined, summary);
      return;
    }

    const deployed = await isContractDeployed(this.deps.publicClient, target.sipa);
    const call = this.buildCall(known, target, deployed);
    const sender = this.txSenderAddress();

    let gasLimit: bigint;
    try {
      gasLimit = await this.estimateGas(call, sender);
    } catch (err) {
      // Re-read: a concurrent sweep draining the balance is terminal; anything else is transient.
      if ((await this.readBalance(target.sipa)) === 0n) {
        await this.deleteTarget(target);
        summary.deleted++;
      } else {
        this.log.debug(`sweep gas estimation failed for ${target.sipa}, deferring: ${errMessage(err)}`);
        await this.defer(target, undefined, summary);
      }
      return;
    }

    let gasPrice: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
    let profit: ProfitEvaluation;
    try {
      gasPrice = await this.gasPrice();
      if (this.deps.config.allowUnprofitable) {
        profit = evaluateProfit({
          maxFeePerGas: gasPrice.maxFeePerGas,
          allowUnprofitable: true,
          maxFeePerGasCap: this.deps.config.maxFeePerGas,
        });
      } else {
        const reward = await estimateDepositReward(
          {
            publicClient: this.deps.publicClient,
            portal: this.deps.portal,
            depositSubsidyManager: this.deps.config.depositSubsidyManager,
          },
          this.deps.token,
          known.depositFeeStore,
        );
        const gasCostValue = await this.deps.priceOracle.getNativeTokenPrice(gasLimit * gasPrice.maxFeePerGas);
        const rewardValue = await this.deps.priceOracle.getTokenPrice(this.deps.token, reward);
        profit = evaluateProfit({
          rewardValue,
          gasCostValue,
          maxFeePerGas: gasPrice.maxFeePerGas,
          minProfit: this.deps.config.minProfit,
          allowUnprofitable: false,
          maxFeePerGasCap: this.deps.config.maxFeePerGas,
        });
      }
    } catch (err) {
      this.log.warn(`profitability check failed for ${target.sipa}: ${errMessage(err)}`);
      await this.defer(target, undefined, summary);
      return;
    }
    if (!profit.ok) {
      await this.defer(target, profit.reason, summary);
      return;
    }

    if (!this.deps.l1TxUtils) {
      // Read-only: we simulated and evaluated profitability but must not broadcast.
      await this.defer(target, undefined, summary);
      return;
    }

    await this.broadcast(target, call, gasLimit, gasPrice, summary);
  }

  private async broadcast(
    target: PendingSIPASweep,
    call: SweepCall,
    gasLimit: bigint,
    gasPrice: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint },
    summary: SweepRunSummary,
  ): Promise<void> {
    const l1TxUtils = this.deps.l1TxUtils!;
    try {
      const { txHash, state } = await l1TxUtils.sendTransactionWithGasPrice(
        { to: call.to, data: call.data },
        { gasLimit },
        gasPrice,
      );
      await this.deps.store.upsertDepositTxLink({
        sipa: target.sipa,
        token: target.token,
        account: l1TxUtils.getSenderAddress().toString().toLowerCase(),
        stateId: state.id,
        txHash,
        submittedAt: this.now(),
      });
      // Background monitor: receipt detection only. Not awaited so the poll loop continues.
      void l1TxUtils
        .monitor(state)
        .catch(err => this.log.warn(`monitor failed for tx ${txHash} nonce=${state.nonce}: ${errMessage(err)}`));
      summary.submitted++;
      // Back off so the tx has time to confirm before the next reconcile.
      await this.defer(target, undefined, summary, { countDeferred: false });
    } catch (err) {
      this.log.warn(`sweep broadcast failed for ${target.sipa}: ${errMessage(err)}`);
      await this.defer(target, undefined, summary);
    }
  }

  /**
   * Reconcile a target against its persisted L1TxState. Returns true when the target was handled.
   * Returns false when the link was cleared.
   */
  private async reconcile(target: PendingSIPASweep, link: DepositTxLink, summary: SweepRunSummary): Promise<boolean> {
    const store = this.deps.l1TxStore;
    if (!store) {
      // Submission is disabled but a link survives from a previous run; ignore it.
      await this.deps.store.deleteDepositTxLink({ sipa: target.sipa, token: target.token });
      return false;
    }

    const state = await store.loadState(link.account, link.stateId);
    if (!state) {
      // Lost track of the state. Drop the link to re-evaluate
      await this.deps.store.deleteDepositTxLink({ sipa: target.sipa, token: target.token });
      return false;
    }

    if (!TerminalTxUtilsState.includes(state.status)) {
      // Tx still pending: refresh backoff only
      await this.defer(target, undefined, summary, { countDeferred: false });
      return true;
    }

    // Terminal: the nonce was consumed (MINED) or the tx was dropped (NOT_MINED). drop the link
    await this.deps.store.deleteDepositTxLink({ sipa: target.sipa, token: target.token });

    if (isMinedSuccess(state)) {
      summary.confirmed++;
      // A nonzero balance means a top-up landed after the linked sweep; keep the target so it re-sweeps.
      if ((await this.readBalance(target.sipa)) === 0n) {
        await this.deleteTarget(target);
        summary.deleted++;
      } else {
        await this.defer(target, undefined, summary);
      }
      return true;
    }

    // Reverted, dropped, or MINED without receipt. next iteration will re-evaluate against current balance
    await this.defer(target, undefined, summary);
    return true;
  }

  private buildCall(known: KnownSIPA, target: PendingSIPASweep, deployed: boolean): SweepCall {
    return buildSweepCall({
      deployed,
      registry: this.deps.registry,
      sipa: target.sipa,
      multicall3: this.deps.config.multicall3Address,
      deployArgs: {
        recipientHash: known.recipientHash.toString(),
        recoveryAddress: known.recoveryAddress.toString(),
        rollupVersion: known.rollupVersion,
        depositPool: known.depositPool.toString(),
        depositFeeStore: known.depositFeeStore.toString(),
      },
      sweepArgs: {
        token: target.token.toString(),
        relayer: this.relayerAddress().toString(),
        subsidyManager: this.depositSubsidyManagerAddress().toString(),
      },
    });
  }

  private async estimateGas(call: SweepCall, sender: EthAddress): Promise<bigint> {
    if (this.deps.l1TxUtils) {
      // L1TxUtils applies its own `gasLimitBufferPercentage` (derived from `gasSafetyMultiplier`).
      return await this.deps.l1TxUtils.estimateGas(sender.toString(), { to: call.to, data: call.data });
    }
    // Read-only path falls back to publicClient + the local multiplier; nothing here ever broadcasts.
    const raw = await this.deps.publicClient.estimateGas({
      account: sender.toString(),
      to: call.to,
      data: call.data,
    });
    const scaled = Math.round(this.deps.config.gasSafetyMultiplier * 1000);
    return (raw * BigInt(scaled)) / 1000n;
  }

  private async gasPrice(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
    if (this.deps.l1TxUtils) {
      const price = await this.deps.l1TxUtils.getGasPrice();
      return { maxFeePerGas: price.maxFeePerGas, maxPriorityFeePerGas: price.maxPriorityFeePerGas };
    }
    return await this.deps.publicClient.estimateFeesPerGas();
  }

  private async rollupVersionMatches(known: KnownSIPA): Promise<boolean> {
    const onchain = await this.deps.publicClient.readContract({
      address: known.depositPool.toString(),
      abi: DepositPoolAbi,
      functionName: 'rollupVersion',
    });
    return BigInt(onchain) === known.rollupVersion;
  }

  private async readBalance(sipa: EthAddress): Promise<bigint> {
    return (await this.deps.publicClient.readContract({
      address: this.deps.token.toString(),
      abi: TestERC20Abi,
      functionName: 'balanceOf',
      args: [sipa.toString()],
    })) as bigint;
  }

  private async deleteTarget(target: PendingSIPASweep): Promise<void> {
    await this.deps.store.deletePendingSIPASweepsForTarget({
      sipa: target.sipa,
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
      { sipa: target.sipa, token: target.token },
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

  private txSenderAddress(): EthAddress {
    if (this.deps.l1TxUtils) {
      return this.deps.l1TxUtils.getSenderAddress();
    }
    return EthAddress.ZERO;
  }

  private relayerAddress(): EthAddress {
    if (this.deps.config.rewardReceiver) {
      return this.deps.config.rewardReceiver;
    }
    if (this.deps.l1TxUtils) {
      return this.deps.l1TxUtils.getSenderAddress();
    }
    return EthAddress.ZERO;
  }

  private depositSubsidyManagerAddress(): EthAddress {
    return this.deps.config.depositSubsidyManager ?? EthAddress.ZERO;
  }

  private now(): Date {
    return this.dateProvider.nowAsDate();
  }
}

function isMinedSuccess(state: L1TxState): boolean {
  if (state.status !== TxUtilsState.MINED) {
    return false;
  }
  // An UnknownMinedTxError path persists MINED with no receipt; treat that as ambiguous (retry) to be
  // safe -- a real success leaves the balance at zero and the next poll cleans the target up.
  return state.receipt?.status === 'success';
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
