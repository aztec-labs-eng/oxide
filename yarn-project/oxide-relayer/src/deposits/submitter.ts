import { EthAddress } from '@aztec/aztec.js/addresses';
import { MULTI_CALL_3_ADDRESS } from '@aztec/ethereum/contracts';
import type { ViemPublicClient } from '@aztec/ethereum/types';
import { TimeoutError } from '@aztec/foundation/error';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { DateProvider } from '@aztec/foundation/timer';

import { ErrorsAbi, OxidePortalAbi, TestERC20Abi, decodeIntentPayload, readSipaSwept } from '@oxide/l1-contracts';
import { type SipaScreener, UnscreenableSipaError } from '@oxide/watcher-lib/sanctions';

import {
  type ChainlinkPriceOracle,
  type L1SubmissionBatchSender,
  type L1SubmissionBatcher,
  L1SubmissionType,
  type RelayerL1TxUtils,
  type SentL1Tx,
  enqueueL1Submission,
} from '@atlatl/atlatl-js';
import { type Hex, type TransactionReceipt, erc20Abi, getAbiItem, maxUint256, parseEventLogs } from 'viem';

import { CauseTransitions } from '../cause_transitions.js';
import type { DepositSubmissionConfig } from '../cli/config.js';
import type { RelayerDeferReason, RelayerTelemetry } from '../relayer_telemetry.js';
import type { KnownSIPA, PendingSIPASweep, PendingSIPASweepReason, StateStore } from '../state/types.js';
import { isContractDeployed } from './multicall.js';
import {
  type ProfitEvaluation,
  computeProfitAwareMaxFeePerGas,
  estimateDepositReward,
  evaluateProfit,
} from './profitability.js';
import type { ResolverPortalSet, ResolverRegistryReader } from './resolver_registry.js';
import { type SweepCall, buildSweepCall } from './sweep_calldata.js';

/** `IOxidePortal.ROLLUP_VERSION()`; sweeps revalidate the portal still pins the SIPA's rollup version. */
const PortalRollupVersionAbi = [
  { type: 'function', name: 'ROLLUP_VERSION', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
] as const;

const SIPASweepBelowDepositFeeError = getAbiItem({ abi: ErrorsAbi, name: 'SIPA__SweepBelowDepositFee' });
const OxidePortalAmountNotAboveFpcFundingCutError = getAbiItem({
  abi: OxidePortalAbi,
  name: 'OxidePortal__AmountNotAboveFpcFundingCut',
});

/** Canonical Multicall3 deployment; batches the deploy+sweep into one atomic L1 tx. */
const MULTICALL3_ADDRESS = EthAddress.fromString(MULTI_CALL_3_ADDRESS);

/** Cap on sweeps evaluated per poll, so a large due set does not burst RPC calls (or gas) on one tick. */
const DEFAULT_MAX_SWEEPS_PER_POLL = 50;

export interface DepositSweepSubmitterDeps {
  publicClient: ViemPublicClient;
  l1TxUtils: RelayerL1TxUtils;
  l1SubmissionBatcher?: L1SubmissionBatcher;
  store: StateStore;
  resolverReader: ResolverRegistryReader;
  /** SIPAFactory an undeployed SIPA is deployed through in the deploy+sweep multicall. */
  sipaFactory: EthAddress;
  /** The Portal underlying. Sweep rewards are always paid in this token, whatever token was sent to the SIPA. */
  portalToken: EthAddress;
  /** DepositSubsidyManager passed to `SIPA.sweep` and queried for the sweep subsidy. */
  depositSubsidyManager: EthAddress;
  priceOracle: ChainlinkPriceOracle;
  chainId: bigint;
  /** Submit sweeps even when unprofitable; shared with the withdrawal processor's batching policy. */
  allowUnprofitable: boolean;
  config: DepositSubmissionConfig;
  sipaScreener: SipaScreener;
  maxSweepsPerPoll?: number;
  telemetry?: RelayerTelemetry;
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
  /** Deferrals whose cause differs from the one the target was last deferred with. The cycle summary reads this. */
  deferredChanged: number;
}

interface PreparedSweep {
  target: PendingSIPASweep;
  known: KnownSIPA;
  call: SweepCall;
  gasLimit: bigint;
  gasPrice: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
  balance: bigint;
  deployed: boolean;
}

interface BroadcastSweep {
  monitor: Promise<void>;
  pending: boolean;
}

/**
 * Polls due sweep targets, revalidates, and submits profitable sweeps. Undeployed
 * SIPAs go through Multicall3; deployed ones are swept directly.
 */
export class DepositSweepSubmitter {
  private readonly log: Logger;
  private readonly dateProvider: DateProvider;
  private readonly backgroundSummary: SweepRunSummary = {
    confirmed: 0,
    submitted: 0,
    deleted: 0,
    deferred: 0,
    deferredChanged: 0,
  };
  /** The cause each target was last deferred with, so a held cause logs once. */
  private readonly deferrals = new CauseTransitions();
  private retryNextBatch = false;

  constructor(private readonly deps: DepositSweepSubmitterDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:deposit-submitter');
    this.dateProvider = deps.dateProvider ?? new DateProvider();
  }

  async runOnce(): Promise<SweepRunSummary> {
    const retry = this.retryNextBatch;
    this.retryNextBatch = false;
    return await enqueueL1Submission(this.deps.l1SubmissionBatcher, this.deps.l1TxUtils, {
      kind: L1SubmissionType.SipaSweep,
      retry,
      submit: sender => this.runBatch(sender),
    });
  }

  private async runBatch(sender: L1SubmissionBatchSender): Promise<SweepRunSummary> {
    const summary = this.drainBackgroundSummary();
    const due = await this.deps.store.listPendingSIPASweeps({
      dueAt: this.now(),
      limit: this.deps.maxSweepsPerPoll ?? DEFAULT_MAX_SWEEPS_PER_POLL,
    });
    if (due.length === 0) {
      return summary;
    }

    this.log.debug('Processing due deposit sweeps', {
      event: 'deposit_sweep_poll',
      dueCount: due.length,
    });

    const portals = await this.deps.resolverReader.inScopePortals();
    const prepared: PreparedSweep[] = [];
    const batchSize = this.deps.config.batchSize;
    for (const target of due) {
      if (prepared.length >= batchSize) {
        break;
      }
      const sweep = await this.prepareTarget(target, portals, summary);
      if (sweep) {
        prepared.push(sweep);
      }
    }
    if (prepared.length === 0) {
      return summary;
    }

    const broadcasts = prepared.map(sweep => this.broadcast(sender, sweep, summary));
    const results = (await Promise.all(broadcasts)).filter((result): result is BroadcastSweep => result !== undefined);
    await Promise.all(results.filter(result => !result.pending).map(result => result.monitor));
    return summary;
  }

  private drainBackgroundSummary(): SweepRunSummary {
    const summary = { ...this.backgroundSummary };
    this.backgroundSummary.confirmed = 0;
    this.backgroundSummary.submitted = 0;
    this.backgroundSummary.deleted = 0;
    this.backgroundSummary.deferred = 0;
    this.backgroundSummary.deferredChanged = 0;
    return summary;
  }

  private async prepareTarget(
    target: PendingSIPASweep,
    portals: ResolverPortalSet,
    summary: SweepRunSummary,
  ): Promise<PreparedSweep | undefined> {
    const known = await this.deps.store.getKnownSIPA(target.sipa);
    if (!known) {
      this.log.warn('Dropping sweep target with no known SIPA metadata', {
        event: 'deposit_sweep_dropped',
        cause: 'unknown_sipa',
        ...sweepLogFields(target),
      });
      await this.deleteTarget(target);
      summary.deleted++;
      return;
    }

    // A due target for a retired SIPA is a leftover, drop it.
    if (known.retiredAt) {
      await this.deleteTarget(target);
      summary.deleted++;
      return;
    }

    const deployed = await isContractDeployed(this.deps.publicClient, target.sipa);

    // A non-resweepable SIPA that anyone already swept can never be swept again: stop watching it. Funds it
    // still holds (or later receives) are only recoverable via the recovery flow.
    if (!known.resweepable && deployed && (await readSipaSwept(this.deps.publicClient, target.sipa.toString()))) {
      this.log.info('Non-resweepable SIPA already swept; retiring SIPA', {
        event: 'deposit_sweep_dropped',
        cause: 'already_swept',
        ...sweepLogFields(target),
      });
      await this.deps.store.retireKnownSIPA(target.sipa);
      this.deferrals.forgetPrefix(sipaKeyPrefix(target.sipa));
      summary.deleted++;
      return;
    }

    const balance = await this.readBalance(target);
    if (balance === 0n) {
      this.log.info('SIPA balance is zero; dropping sweep target', {
        event: 'deposit_sweep_dropped',
        cause: 'zero_balance',
        ...sweepLogFields(target),
      });
      await this.deleteTarget(target);
      summary.deleted++;
      return;
    }

    // The cached scope check costs nothing; the screen behind it can scan the chain. Cheap gate first.
    if (!portals.match(known.portal).inScope) {
      const changed = await this.defer(target, undefined, summary, {
        cause: 'pool_out_of_scope',
        deferReason: 'pool_out_of_scope',
      });
      const write = changed ? this.log.info : this.log.debug;
      write.call(this.log, 'Deposit pool out of resolver scope; deferring sweep', {
        event: 'deposit_sweep_deferred',
        cause: 'pool_out_of_scope',
        portal: known.portal.toString().toLowerCase(),
        ...sweepLogFields(target),
      });
      return;
    }

    if (!(await this.passesScreening(target, known, summary))) {
      return;
    }

    if (!(await this.rollupVersionMatches(known))) {
      this.log.warn('On-chain rollup version mismatch; deferring sweep', {
        event: 'deposit_sweep_deferred',
        cause: 'rollup_version_mismatch',
        expectedRollupVersion: known.rollupVersion.toString(),
        ...sweepLogFields(target),
      });
      await this.defer(target, undefined, summary, {
        cause: 'rollup_version_mismatch',
        deferReason: 'rollup_version_mismatch',
      });
      return;
    }

    const call = this.buildCall(known, target, deployed);
    const sender = this.txSenderAddress();

    let gasLimit: bigint;
    let gasPrice: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
    try {
      gasPrice = await this.gasPrice();
      gasLimit = await this.estimateGas(call, sender, gasPrice.maxFeePerGas);
    } catch (err) {
      // A fee-floor or FPC-cut revert is permanent until a later transfer tops the SIPA up. Drop this work item
      // rather than retrying it forever; Transfer discovery (or periodic balance reconciliation) will requeue it then.
      const depositFloorCause = depositFloorRevertCause(err);
      if (depositFloorCause) {
        this.log.info('Sweep is below the deposit floor; dropping sweep target until it is topped up', {
          event: 'deposit_sweep_dropped',
          cause: depositFloorCause,
          balance: balance.toString(),
          ...sweepLogFields(target),
        });
        await this.deleteTarget(target);
        summary.deleted++;
        // Re-read: a concurrent sweep draining the balance is also terminal; other failures are transient.
      } else if ((await this.readBalance(target)) === 0n) {
        this.log.info('Balance drained after failed gas estimate; dropping sweep target', {
          event: 'deposit_sweep_dropped',
          cause: 'zero_balance',
          ...sweepLogFields(target),
        });
        await this.deleteTarget(target);
        summary.deleted++;
      } else {
        this.log.warn('Sweep gas estimation failed; deferring', {
          event: 'deposit_sweep_deferred',
          cause: 'gas_estimate_failed',
          error: errMessage(err),
          balance: balance.toString(),
          sweepPath: deployed ? 'direct' : 'multicall',
          ...sweepLogFields(target),
        });
        await this.defer(target, undefined, summary, {
          cause: 'gas_estimate_failed',
          deferReason: 'gas_estimate_failed',
        });
      }
      return;
    }

    let profit: ProfitEvaluation;
    try {
      if (this.deps.allowUnprofitable) {
        // Submitting regardless of profit skips the reward quote entirely, so there is nothing to evaluate.
        profit = { ok: true };
      } else {
        const reward = await estimateDepositReward(
          { publicClient: this.deps.publicClient },
          {
            sipa: target.sipa,
            implementation: known.implementation,
            sweep: call,
            sender,
            gasPriceWei: gasPrice.maxFeePerGas,
          },
        );
        // The reward is paid in the 18-decimal USD-pegged Portal underlying, so it is already an oracle quote.
        const rewardValue = reward;
        const usdPerWei = await this.deps.priceOracle.weiToUSD(1n);
        gasPrice = {
          ...gasPrice,
          maxFeePerGas: computeProfitAwareMaxFeePerGas({
            rewardValue,
            minProfit: this.deps.config.minProfit,
            gasLimit,
            usdPerWei,
            networkMaxFeePerGas: gasPrice.maxFeePerGas,
          }),
        };
        const gasCostValue = await this.deps.priceOracle.weiToUSD(gasLimit * gasPrice.maxFeePerGas);
        profit = evaluateProfit({ rewardValue, gasCostValue, minProfit: this.deps.config.minProfit });
      }
    } catch (err) {
      this.log.warn('Profitability check failed; deferring sweep', {
        event: 'deposit_sweep_deferred',
        cause: 'profitability_error',
        error: errMessage(err),
        ...sweepLogFields(target),
      });
      await this.defer(target, undefined, summary, {
        cause: 'profitability_error',
        deferReason: 'profitability_error',
      });
      return;
    }
    if (!profit.ok) {
      const changed = await this.defer(target, profit.reason, summary, { cause: profit.reason ?? 'unprofitable' });
      const write = changed ? this.log.info : this.log.debug;
      write.call(this.log, 'Sweep deferred by profitability gate', {
        event: 'deposit_sweep_deferred',
        cause: profit.reason,
        balance: balance.toString(),
        ...sweepLogFields(target),
      });
      return;
    }

    return { target, known, call, gasLimit, gasPrice, balance, deployed };
  }

  private async broadcast(
    sender: L1SubmissionBatchSender,
    prepared: PreparedSweep,
    summary: SweepRunSummary,
  ): Promise<BroadcastSweep | undefined> {
    const { target, call, gasLimit, gasPrice, balance, deployed } = prepared;
    let sent: SentL1Tx;
    try {
      sent = await sender.sendTransactionWithGasPrice({ to: call.to, data: call.data }, { gasLimit }, gasPrice);
    } catch (err) {
      this.log.warn('Sweep broadcast failed; deferring', {
        event: 'deposit_sweep_deferred',
        cause: 'broadcast_failed',
        error: errMessage(err),
        balance: balance.toString(),
        sweepPath: deployed ? 'direct' : 'multicall',
        ...sweepLogFields(target),
      });
      await this.defer(target, undefined, summary, {
        cause: 'broadcast_failed',
        deferReason: 'broadcast_failed',
      });
      return;
    }
    const { txHash, state, settled } = sent;
    this.log.info('Submitted deposit sweep', {
      event: 'deposit_sweep_submitted',
      txHash,
      nonce: state.nonce,
      gasLimit: gasLimit.toString(),
      balance: balance.toString(),
      sweepPath: deployed ? 'direct' : 'multicall',
      l1To: call.to.toLowerCase(),
      ...sweepLogFields(target),
    });
    summary.submitted++;
    this.deps.telemetry?.sweepOutcome('submitted');
    const pendingMarker = Symbol('pending');
    let pending = false;
    try {
      pending = (await Promise.race([settled, Promise.resolve(pendingMarker)])) === pendingMarker;
    } catch {
      // An already rejected monitor is terminal and must be processed before this run returns.
    }
    const monitor = this.monitorBroadcast(sent, prepared, pending ? this.backgroundSummary : summary);
    return { monitor, pending };
  }

  private async monitorBroadcast(sent: SentL1Tx, prepared: PreparedSweep, summary: SweepRunSummary): Promise<void> {
    const { target, known } = prepared;
    const { txHash, state, settled } = sent;
    let receipt: TransactionReceipt;
    try {
      receipt = await settled;
    } catch (err) {
      // A TimeoutError is the relay's normal drop outcome on mainnet; on a public mempool the tx may still land.
      // Either way the chain is the source of truth: re-evaluate from the balance and swept flag next poll.
      this.log.warn('Deposit sweep tx finished without success; will retry', {
        event: 'deposit_sweep_failed',
        txHash,
        nonce: state.nonce,
        error: errMessage(err),
        ...sweepLogFields(target),
      });
      // No receipt, so there is no gas to record here.
      this.deps.telemetry?.sweepOutcome('failed');
      this.retryNextBatch = true;
      await this.defer(target, undefined, summary, {
        cause: 'send_failed',
        countDeferred: false,
        backoffMs: err instanceof TimeoutError ? 0 : undefined,
      });
      return;
    }
    if (receipt.status !== 'success') {
      // A revert-protected relay drops a reverting tx; a public mempool (Sepolia, dev) mines it and charges the gas.
      this.log.warn('Deposit sweep tx reverted; will retry', {
        event: 'deposit_sweep_failed',
        txHash,
        nonce: state.nonce,
        receiptStatus: receipt.status,
        ...sweepLogFields(target),
      });
      this.deps.telemetry?.gasSpentWei('deposit_sweep', receipt.gasUsed * receipt.effectiveGasPrice);
      this.deps.telemetry?.sweepOutcome('failed');
      await this.defer(target, undefined, summary, {
        cause: 'tx_reverted',
        countDeferred: false,
        backoffMs: 0,
      });
      return;
    }

    summary.confirmed++;
    this.deps.telemetry?.sweepOutcome('confirmed');
    this.deps.telemetry?.gasSpentWei('deposit_sweep', receipt.gasUsed * receipt.effectiveGasPrice);
    this.deps.telemetry?.tipReceived(
      'deposit_sweep',
      rewardPaidTo(receipt, this.deps.portalToken, this.relayerAddress()),
    );
    const remainingBalance = await this.readBalance(target);
    this.log.info('Deposit sweep confirmed on L1', {
      event: 'deposit_sweep_confirmed',
      txHash,
      nonce: state.nonce,
      remainingBalance: remainingBalance.toString(),
      ...sweepLogFields(target),
    });
    if (!known.resweepable) {
      // A swept non-resweepable SIPA can never be swept again: stop watching it. Any remaining balance is
      // only recoverable via the recovery flow.
      if (remainingBalance > 0n) {
        this.log.warn('Balance left on swept non-resweepable SIPA; recoverable only via recovery flow', {
          event: 'deposit_sweep_stranded_balance',
          remainingBalance: remainingBalance.toString(),
          ...sweepLogFields(target),
        });
      }
      await this.deps.store.retireKnownSIPA(target.sipa);
      this.deferrals.forgetPrefix(sipaKeyPrefix(target.sipa));
      summary.deleted++;
    } else if (remainingBalance === 0n) {
      await this.deleteTarget(target);
      summary.deleted++;
    } else {
      this.log.info('SIPA topped up after sweep; will re-sweep', {
        event: 'deposit_sweep_requeued',
        remainingBalance: remainingBalance.toString(),
        ...sweepLogFields(target),
      });
      await this.defer(target, undefined, summary, { cause: 'requeued' });
    }
  }

  private async passesScreening(
    target: PendingSIPASweep,
    known: KnownSIPA,
    summary: SweepRunSummary,
  ): Promise<boolean> {
    let sanctioned: boolean;
    try {
      sanctioned = await this.deps.sipaScreener.isSanctioned({
        sipa: target.sipa,
        recoveryAddress: known.recoveryAddress,
      });
    } catch (err) {
      const unscreenable = err instanceof UnscreenableSipaError;
      this.log.warn('Sanctions screening errored; deferring sweep', {
        event: 'deposit_sweep_deferred',
        cause: unscreenable ? 'unscreenable' : 'screening_error',
        error: errMessage(err),
        ...sweepLogFields(target),
      });
      await this.defer(target, 'screening_error', summary, {
        cause: unscreenable ? 'unscreenable' : 'screening_error',
        deferReason: unscreenable ? 'unscreenable' : 'screening_error',
      });
      return false;
    }
    if (sanctioned) {
      this.log.warn('Blocking sanctioned SIPA', {
        event: 'deposit_sweep_blocked',
        cause: 'non_compliant',
        recoveryAddress: known.recoveryAddress.toString().toLowerCase(),
        ...sweepLogFields(target),
      });
      await this.deps.store.blockSIPA(target.sipa, 'non_compliant');
      this.deferrals.forgetPrefix(sipaKeyPrefix(target.sipa));
      summary.deleted++;
      this.deps.telemetry?.sweepOutcome('blocked');
      return false;
    }
    return true;
  }

  private buildCall(known: KnownSIPA, target: PendingSIPASweep, deployed: boolean): SweepCall {
    // The intent is opaque to the relayer: decode `(intentData, proofs)` out of the stored payload and feed them
    // straight to `sweep`. The SIPA base re-checks `keccak256(intentData) == intentHash` and the impl decodes the rest.
    const { intentData, proofs } = decodeIntentPayload(`0x${known.intentPayload.toString('hex')}` as Hex);
    return buildSweepCall({
      deployed,
      sipaFactory: this.deps.sipaFactory,
      sipa: target.sipa,
      depositSubsidyManager: this.deps.depositSubsidyManager,
      multicall3: MULTICALL3_ADDRESS,
      deployArgs: {
        implementation: known.implementation.toString(),
        intentHash: known.intentHash.toString(),
        recoveryAddress: known.recoveryAddress.toString(),
        rollupVersion: known.rollupVersion,
        resweepable: known.resweepable,
      },
      sweepArgs: {
        token: target.token.toString(),
        relayer: this.relayerAddress().toString(),
        intentData,
        proofs,
      },
    });
  }

  /**
   * Gas the sweep burns when sent at `gasPriceWei`.
   *
   * Priced, because the subsidy the sweep pays itself is priced on the transaction's own gas price: an unpriced
   * estimate runs at a gas price of zero, takes the no-payout branch, and misses the transfer the real sweep makes.
   * The relayer runs L1TxUtils with no gas limit buffer, so this estimate is both the limit the sweep is sent with
   * and the gas the profit check prices — an estimate short of the payout is a sweep that runs out of gas. The
   * balance override keeps the priced estimate from being capped by what the sender happens to hold, the same way
   * the reward quote's simulation is.
   */
  private async estimateGas(call: SweepCall, sender: EthAddress, gasPriceWei: bigint): Promise<bigint> {
    return await this.deps.publicClient.estimateGas({
      account: sender.toString(),
      to: call.to,
      data: call.data,
      gasPrice: gasPriceWei,
      stateOverride: [{ address: sender.toString(), balance: maxUint256 }],
    });
  }

  private async gasPrice(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
    const price = await this.deps.l1TxUtils.getGasPrice();
    return { maxFeePerGas: price.maxFeePerGas, maxPriorityFeePerGas: price.maxPriorityFeePerGas };
  }

  private async rollupVersionMatches(known: KnownSIPA): Promise<boolean> {
    const onchain = await this.deps.publicClient.readContract({
      address: known.portal.toString(),
      abi: PortalRollupVersionAbi,
      functionName: 'ROLLUP_VERSION',
    });
    return BigInt(onchain) === known.rollupVersion;
  }

  private async readBalance(target: PendingSIPASweep): Promise<bigint> {
    return (await this.deps.publicClient.readContract({
      address: target.token.toString(),
      abi: TestERC20Abi,
      functionName: 'balanceOf',
      args: [target.sipa.toString()],
    })) as bigint;
  }

  private async deleteTarget(target: PendingSIPASweep): Promise<void> {
    await this.deps.store.deletePendingSIPASweepsForTarget({
      sipa: target.sipa,
      token: target.token,
    });
    this.deferrals.forget(sweepKey(target));
  }

  /** Records the deferral and returns whether its cause is new for this target. */
  private async defer(
    target: PendingSIPASweep,
    reason: PendingSIPASweepReason | undefined,
    summary: SweepRunSummary,
    opts: { cause: string; countDeferred?: boolean; backoffMs?: number; deferReason?: RelayerDeferReason },
  ): Promise<boolean> {
    const now = this.now();
    const updated = await this.deps.store.updatePendingSIPASweepRetry(
      { sipa: target.sipa, token: target.token },
      {
        lastCheckedAt: now,
        nextCheckAt: new Date(now.getTime() + (opts.backoffMs ?? this.deps.config.retryBackoffMs)),
        lastReason: reason,
      },
    );
    // Another path deleted or blocked the target while this one ran. Nothing was deferred, so nothing is counted.
    if (!updated) {
      this.deferrals.forget(sweepKey(target));
      return false;
    }
    summary.deferred++;
    // A terminal-failure retry (countDeferred: false) is already counted as 'failed'; only count genuine defers.
    if (opts.countDeferred !== false) {
      this.deps.telemetry?.sweepOutcome('deferred', opts.deferReason ?? reason ?? 'other');
    }
    const changed = this.deferrals.changed(sweepKey(target), opts.cause);
    if (changed) {
      summary.deferredChanged++;
    }
    return changed;
  }

  private txSenderAddress(): EthAddress {
    return this.deps.l1TxUtils.getSenderAddress();
  }

  private relayerAddress(): EthAddress {
    return this.deps.config.rewardReceiver ?? this.deps.l1TxUtils.getSenderAddress();
  }

  private now(): Date {
    return this.dateProvider.nowAsDate();
  }
}

/** Portal-token amount the sweep paid the reward receiver, read from the mined receipt's Transfer logs. */
export function rewardPaidTo(receipt: TransactionReceipt, token: EthAddress, receiver: EthAddress): bigint {
  const tokenAddress = token.toString().toLowerCase();
  const receiverAddress = receiver.toString().toLowerCase();
  try {
    return parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs: receipt.logs, strict: false })
      .filter(log => log.address.toLowerCase() === tokenAddress && log.args.to?.toLowerCase() === receiverAddress)
      .reduce((sum, log) => sum + (log.args.value ?? 0n), 0n);
  } catch {
    return 0n;
  }
}

/** Viem exposes decoded custom errors in the cause chain when the RPC returns revert data. */
function depositFloorRevertCause(error: unknown): 'below_fee' | 'below_fpc_cut' | undefined {
  for (let current: any = error; current && typeof current === 'object'; current = current.cause) {
    if (current.data?.errorName === SIPASweepBelowDepositFeeError.name) {
      return 'below_fee';
    }
    if (current.data?.errorName === OxidePortalAmountNotAboveFpcFundingCutError.name) {
      return 'below_fpc_cut';
    }
  }
  return undefined;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * One deferral-memory key for each sweep target. `createdAt` is part of it: a deleted target that a later transfer
 * recreates is a new work item, and it must report its cause again even when the cause is the same one.
 */
function sweepKey(target: PendingSIPASweep): string {
  const token = target.token.toString().toLowerCase();
  return `${sipaKeyPrefix(target.sipa)}${token}:${target.createdAt?.toISOString() ?? ''}`;
}

/** Every sweep key of one SIPA starts with this, so retiring or blocking the SIPA evicts all of its tokens. */
function sipaKeyPrefix(sipa: EthAddress): string {
  return `${sipa.toString().toLowerCase()}:`;
}

function sweepLogFields(target: { sipa: EthAddress; token: EthAddress }): { sipa: string; token: string } {
  return {
    sipa: target.sipa.toString().toLowerCase(),
    token: target.token.toString().toLowerCase(),
  };
}
