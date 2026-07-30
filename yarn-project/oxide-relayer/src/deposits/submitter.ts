import { EthAddress } from '@aztec/aztec.js/addresses';
import { MULTI_CALL_3_ADDRESS } from '@aztec/ethereum/contracts';
import { type IL1TxStore, type L1TxState, TerminalTxUtilsState, TxUtilsState } from '@aztec/ethereum/l1-tx-utils';
import type { ViemPublicClient } from '@aztec/ethereum/types';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { DateProvider } from '@aztec/foundation/timer';

import type { PriceOracle } from '@oxide/atlatl-oxide/types.js';
import { SIPAAbi, TestERC20Abi, readSipaSwept } from '@oxide/l1-contracts';

import type { QueuedL1TxUtils } from '@atlatl/atlatl-js';
import { type Hex, parseAbiItem } from 'viem';

import type { DepositSubmissionConfig } from '../cli/config.js';
import type { DepositTxLink, KnownSIPA, PendingSIPASweep, PendingSIPASweepReason, StateStore } from '../state/types.js';
import {
  type BuiltFundingProof,
  type FundingLogRef,
  PROVABLE_WINDOW_BLOCKS,
  type RpcTransport,
  buildFundingProof,
} from './funding_proof.js';
import { isContractDeployed } from './multicall.js';
import {
  type ProfitEvaluation,
  computeProfitAwareMaxFeePerGas,
  estimateDepositReward,
  evaluateProfit,
} from './profitability.js';
import type { ResolverRegistryReader } from './resolver_registry.js';
import { type SweepCall, buildSweepCall } from './sweep_calldata.js';

/** `IDepositPool.rollupVersion()`; sweeps revalidate the pool still pins the SIPA's rollup version. */
const DepositPoolAbi = [
  { type: 'function', name: 'rollupVersion', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint32' }] },
] as const;

/** Canonical Multicall3 deployment; batches the deploy+sweep into one atomic L1 tx. */
const MULTICALL3_ADDRESS = EthAddress.fromString(MULTI_CALL_3_ADDRESS);

const TRANSFER_EVENT = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');

/** Page size for the fallback funding-transfer scan; stays under typical RPC `eth_getLogs` range caps. */
const FUNDING_SCAN_CHUNK_BLOCKS = 2000n;

export interface DepositSweepSubmitterDeps {
  publicClient: ViemPublicClient;
  l1TxUtils: QueuedL1TxUtils;
  l1TxStore: IL1TxStore;
  store: StateStore;
  resolverReader: ResolverRegistryReader;
  registry: EthAddress;
  portal: EthAddress;
  /** The Portal underlying. Sweep rewards are always paid in this token, whatever token was sent to the SIPA. */
  portalToken: EthAddress;
  priceOracle: PriceOracle;
  chainId: bigint;
  /** Submit sweeps even when unprofitable; shared with the withdrawal processor's batching policy. */
  allowUnprofitable: boolean;
  /** Optional ceiling on `maxFeePerGas` (wei); sweeps above it are deferred. */
  maxFeePerGas?: bigint;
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
  }

  async runOnce(): Promise<SweepRunSummary> {
    const summary: SweepRunSummary = { confirmed: 0, submitted: 0, deleted: 0, deferred: 0 };
    const due = await this.deps.store.listPendingSIPASweeps({ dueAt: this.now() });
    if (due.length === 0) {
      return summary;
    }

    this.log.info('Processing due deposit sweeps', {
      event: 'deposit_sweep_poll',
      dueCount: due.length,
    });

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

    // Reconcile an in-flight tx before considering a fresh send.
    const link = await this.deps.store.getDepositTxLink({
      sipa: target.sipa,
      token: target.token,
    });
    if (link) {
      const handled = await this.reconcile(target, known, link, summary);
      if (handled) {
        return;
      }
      // Link cleared (terminal failure or stale): fall through to a fresh evaluation.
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

    if (this.deps.isCompliant) {
      let compliant: boolean;
      try {
        compliant = await this.deps.isCompliant({ sipa: target.sipa, recoveryAddress: known.recoveryAddress });
      } catch (err) {
        this.log.warn('Compliance check errored; deferring sweep', {
          event: 'deposit_sweep_deferred',
          cause: 'screening_error',
          error: errMessage(err),
          ...sweepLogFields(target),
        });
        await this.defer(target, 'screening_error', summary);
        return;
      }
      if (!compliant) {
        this.log.warn('Blocking non-compliant SIPA', {
          event: 'deposit_sweep_blocked',
          cause: 'non_compliant',
          recoveryAddress: known.recoveryAddress.toString().toLowerCase(),
          ...sweepLogFields(target),
        });
        await this.deps.store.blockSIPA(target.sipa, 'non_compliant');
        summary.deleted++;
        return;
      }
    }

    if (!pools.match(known.depositPool, known.depositFeeStore).inScope) {
      this.log.info('Deposit pool out of resolver scope; deferring sweep', {
        event: 'deposit_sweep_deferred',
        cause: 'pool_out_of_scope',
        depositPool: known.depositPool.toString().toLowerCase(),
        depositFeeStore: known.depositFeeStore.toString().toLowerCase(),
        ...sweepLogFields(target),
      });
      await this.defer(target, undefined, summary);
      return;
    }

    if (!(await this.rollupVersionMatches(known))) {
      this.log.warn('On-chain rollup version mismatch; deferring sweep', {
        event: 'deposit_sweep_deferred',
        cause: 'rollup_version_mismatch',
        expectedRollupVersion: known.rollupVersion.toString(),
        ...sweepLogFields(target),
      });
      await this.defer(target, undefined, summary);
      return;
    }

    const funding = await this.selectFunding(target, balance, deployed);
    if (!funding) {
      this.log.warn('No provable funding transfer for balance; deferring sweep', {
        event: 'deposit_sweep_deferred',
        cause: 'no_provable_funding',
        balance: balance.toString(),
        ...sweepLogFields(target),
      });
      await this.defer(target, undefined, summary);
      return;
    }

    const call = this.buildCall(known, target, deployed, funding);
    const sender = this.txSenderAddress();

    let gasLimit: bigint;
    try {
      gasLimit = await this.estimateGas(call, sender);
    } catch (err) {
      // Re-read: a concurrent sweep draining the balance is terminal; anything else is transient.
      if ((await this.readBalance(target)) === 0n) {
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
        await this.defer(target, undefined, summary);
      }
      return;
    }

    let gasPrice: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
    let profit: ProfitEvaluation;
    try {
      gasPrice = await this.gasPrice();
      if (this.deps.allowUnprofitable) {
        profit = evaluateProfit({
          maxFeePerGas: gasPrice.maxFeePerGas,
          allowUnprofitable: true,
          maxFeePerGasCap: this.deps.maxFeePerGas,
        });
      } else {
        const reward = await estimateDepositReward(
          {
            publicClient: this.deps.publicClient,
            portal: this.deps.portal,
            depositSubsidyManager: this.deps.config.depositSubsidyManager,
          },
          { sentToken: target.token, portalToken: this.deps.portalToken },
          known.depositFeeStore,
        );
        const rewardValue = await this.deps.priceOracle.getTokenPrice(this.deps.portalToken, reward);
        const nativeUnitPrice = await this.deps.priceOracle.getNativeTokenPrice(1n);
        gasPrice = {
          ...gasPrice,
          maxFeePerGas: computeProfitAwareMaxFeePerGas({
            rewardValue,
            minProfit: this.deps.config.minProfit,
            gasLimit,
            nativeUnitPrice,
            networkMaxFeePerGas: gasPrice.maxFeePerGas,
            maxFeePerGasCap: this.deps.maxFeePerGas,
          }),
        };
        const gasCostValue = await this.deps.priceOracle.getNativeTokenPrice(gasLimit * gasPrice.maxFeePerGas);
        profit = evaluateProfit({
          rewardValue,
          gasCostValue,
          maxFeePerGas: gasPrice.maxFeePerGas,
          minProfit: this.deps.config.minProfit,
          allowUnprofitable: false,
          maxFeePerGasCap: this.deps.maxFeePerGas,
        });
      }
    } catch (err) {
      this.log.warn('Profitability check failed; deferring sweep', {
        event: 'deposit_sweep_deferred',
        cause: 'profitability_error',
        error: errMessage(err),
        ...sweepLogFields(target),
      });
      await this.defer(target, undefined, summary);
      return;
    }
    if (!profit.ok) {
      this.log.info('Sweep deferred by profitability gate', {
        event: 'deposit_sweep_deferred',
        cause: profit.reason,
        balance: balance.toString(),
        ...sweepLogFields(target),
      });
      await this.defer(target, profit.reason, summary);
      return;
    }

    await this.broadcast(target, call, gasLimit, gasPrice, summary, balance, deployed, funding);
  }

  private async broadcast(
    target: PendingSIPASweep,
    call: SweepCall,
    gasLimit: bigint,
    gasPrice: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint },
    summary: SweepRunSummary,
    balance: bigint,
    deployed: boolean,
    funding: BuiltFundingProof,
  ): Promise<void> {
    const l1TxUtils = this.deps.l1TxUtils;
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
      this.log.info('Submitted deposit sweep', {
        event: 'deposit_sweep_submitted',
        txHash,
        nonce: state.nonce,
        gasLimit: gasLimit.toString(),
        balance: balance.toString(),
        funder: funding.funder.toLowerCase(),
        fundingAmount: funding.amount.toString(),
        sweepPath: deployed ? 'direct' : 'multicall',
        l1To: call.to.toLowerCase(),
        ...sweepLogFields(target),
      });
      void l1TxUtils.monitor(state).catch(err =>
        this.log.error('L1 tx monitor failed', err, {
          event: 'deposit_sweep_monitor_error',
          txHash,
          nonce: state.nonce,
          ...sweepLogFields(target),
        }),
      );
      summary.submitted++;
      // Back off so the tx has time to confirm before the next reconcile.
      await this.defer(target, undefined, summary, { countDeferred: false });
    } catch (err) {
      this.log.warn('Sweep broadcast failed; deferring', {
        event: 'deposit_sweep_deferred',
        cause: 'broadcast_failed',
        error: errMessage(err),
        balance: balance.toString(),
        sweepPath: deployed ? 'direct' : 'multicall',
        ...sweepLogFields(target),
      });
      await this.defer(target, undefined, summary);
    }
  }

  /**
   * Reconcile a target against its persisted L1TxState. Returns true when the target was handled.
   * Returns false when the link was cleared.
   */
  private async reconcile(
    target: PendingSIPASweep,
    known: KnownSIPA,
    link: DepositTxLink,
    summary: SweepRunSummary,
  ): Promise<boolean> {
    const state = await this.deps.l1TxStore.loadState(link.account, link.stateId);
    if (!state) {
      // Lost track of the state. Drop the link to re-evaluate
      await this.deps.store.deleteDepositTxLink({ sipa: target.sipa, token: target.token });
      return false;
    }

    if (!TerminalTxUtilsState.includes(state.status)) {
      this.log.info('Deposit sweep tx still pending', {
        event: 'deposit_sweep_pending',
        txHash: link.txHash,
        nonce: state.nonce,
        status: state.status,
        ...sweepLogFields(target),
      });
      await this.defer(target, undefined, summary, { countDeferred: false });
      return true;
    }

    // NOT_MINED can be recorded while the tx is in fact still live: a timeout cancellation that failed to send
    // (e.g. rejected as an underpriced replacement) leaves the original in the mempool. Submitting fresh work now
    // would land at the next nonce, stacked behind it -- the exact duplication this submitter must never produce.
    // Hold the link until the nonce either mines or drops out of the mempool.
    if (state.status === TxUtilsState.NOT_MINED && (await this.nonceStillInMempool(link.account, state.nonce))) {
      await this.defer(target, undefined, summary, { countDeferred: false });
      return true;
    }

    // Terminal: the nonce was consumed (MINED) or the tx was dropped (NOT_MINED). drop the link
    await this.deps.store.deleteDepositTxLink({ sipa: target.sipa, token: target.token });

    if (isMinedSuccess(state)) {
      summary.confirmed++;
      const remainingBalance = await this.readBalance(target);
      this.log.info('Deposit sweep confirmed on L1', {
        event: 'deposit_sweep_confirmed',
        txHash: link.txHash,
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
        await this.defer(target, undefined, summary);
      }
      return true;
    }

    this.log.warn('Deposit sweep tx finished without success; will retry', {
      event: 'deposit_sweep_failed',
      txHash: link.txHash,
      nonce: state.nonce,
      status: state.status,
      receiptStatus: state.receipt?.status,
      ...sweepLogFields(target),
    });
    await this.defer(target, undefined, summary);
    return true;
  }

  /** True when the account's nonce is unconsumed on-chain but a tx for it still sits in the mempool. */
  private async nonceStillInMempool(account: string, nonce: number): Promise<boolean> {
    const address = account as `0x${string}`;
    const [latest, pending] = await Promise.all([
      this.deps.publicClient.getTransactionCount({ address, blockTag: 'latest' }),
      this.deps.publicClient.getTransactionCount({ address, blockTag: 'pending' }),
    ]);
    return latest <= nonce && pending > nonce;
  }

  private buildCall(
    known: KnownSIPA,
    target: PendingSIPASweep,
    deployed: boolean,
    funding: BuiltFundingProof,
  ): SweepCall {
    return buildSweepCall({
      deployed,
      registry: this.deps.registry,
      sipa: target.sipa,
      multicall3: MULTICALL3_ADDRESS,
      deployArgs: {
        recipientCommitment: known.recipientCommitment.toString(),
        recoveryAddress: known.recoveryAddress.toString(),
        rollupVersion: known.rollupVersion,
        depositPool: known.depositPool.toString(),
        depositFeeStore: known.depositFeeStore.toString(),
        resweepable: known.resweepable,
      },
      sweepArgs: {
        token: target.token.toString(),
        relayer: this.relayerAddress().toString(),
        subsidyManager: this.depositSubsidyManagerAddress().toString(),
        fundingProof: funding.proof,
      },
    });
  }

  /**
   * Picks the funding transfer the sweep will prove and relay: the newest still-provable `Transfer` to the SIPA
   * whose amount fits the current balance and whose funding id the SIPA has not consumed. Candidates come from the
   * transfer triggers recorded at discovery; a balance-discovered SIPA with no recorded transfer falls back to
   * scanning the provable window's logs. Returns undefined when no candidate qualifies — e.g. every funding is
   * older than the EIP-2935 history window, leaving the balance recoverable only via the recovery flow.
   */
  private async selectFunding(
    target: PendingSIPASweep,
    balance: bigint,
    deployed: boolean,
  ): Promise<BuiltFundingProof | undefined> {
    for (const ref of await this.fundingCandidates(target)) {
      let built: BuiltFundingProof;
      try {
        built = await buildFundingProof(this.deps.publicClient as unknown as RpcTransport, ref);
      } catch (err) {
        this.log.warn('Failed to build funding proof for candidate; skipping', {
          event: 'deposit_funding_proof_failed',
          txHash: ref.txHash,
          logIndex: ref.logIndex,
          error: errMessage(err),
          ...sweepLogFields(target),
        });
        continue;
      }
      if (built.amount === 0n || built.amount > balance) {
        continue;
      }
      if (deployed && (await this.fundingUsed(target.sipa, built.fundingId))) {
        continue;
      }
      return built;
    }
    return undefined;
  }

  /** Provable funding transfers to the SIPA, newest first. */
  private async fundingCandidates(target: PendingSIPASweep): Promise<FundingLogRef[]> {
    const head = await this.deps.publicClient.getBlockNumber();
    const minBlock = head > PROVABLE_WINDOW_BLOCKS ? head - PROVABLE_WINDOW_BLOCKS : 0n;

    const triggers = await this.deps.store.listSIPASweepTriggers({ sipa: target.sipa, token: target.token });
    const fromTriggers = triggers
      .filter(t => t.source === 'transfer' && t.txHash && t.block !== undefined && t.block >= minBlock)
      .sort((a, b) => (a.block! < b.block! ? 1 : -1))
      .map(t => ({ txHash: t.txHash!, logIndex: t.logIndex ?? 0 }));
    if (fromTriggers.length > 0) {
      return fromTriggers;
    }

    // No usable trigger (balance-discovered SIPA, or every trigger aged out): scan the provable window newest-first.
    for (let to = head; to >= minBlock; to = to - FUNDING_SCAN_CHUNK_BLOCKS - 1n) {
      const from = to > minBlock + FUNDING_SCAN_CHUNK_BLOCKS ? to - FUNDING_SCAN_CHUNK_BLOCKS : minBlock;
      const logs = await this.deps.publicClient.getLogs({
        address: target.token.toString(),
        event: TRANSFER_EVENT,
        args: { to: target.sipa.toString() },
        fromBlock: from,
        toBlock: to,
      });
      if (logs.length > 0) {
        return logs
          .sort((a, b) => (a.blockNumber! < b.blockNumber! ? 1 : -1))
          .map(l => ({ txHash: l.transactionHash!, logIndex: Number(l.logIndex!) }));
      }
      if (from === minBlock) {
        break;
      }
    }
    return [];
  }

  /** Whether the SIPA already swept this funding log (`usedFundings[fundingId]`). */
  private async fundingUsed(sipa: EthAddress, fundingId: Hex): Promise<boolean> {
    return (await this.deps.publicClient.readContract({
      address: sipa.toString(),
      abi: SIPAAbi,
      functionName: 'usedFundings',
      args: [fundingId],
    })) as boolean;
  }

  private async estimateGas(call: SweepCall, sender: EthAddress): Promise<bigint> {
    // L1TxUtils applies its own `gasLimitBufferPercentage` (derived from `gasSafetyMultiplier`).
    return await this.deps.l1TxUtils.estimateGas(sender.toString(), { to: call.to, data: call.data });
  }

  private async gasPrice(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
    const price = await this.deps.l1TxUtils.getGasPrice();
    return { maxFeePerGas: price.maxFeePerGas, maxPriorityFeePerGas: price.maxPriorityFeePerGas };
  }

  private async rollupVersionMatches(known: KnownSIPA): Promise<boolean> {
    const onchain = await this.deps.publicClient.readContract({
      address: known.depositPool.toString(),
      abi: DepositPoolAbi,
      functionName: 'rollupVersion',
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
    return this.deps.l1TxUtils.getSenderAddress();
  }

  private relayerAddress(): EthAddress {
    return this.deps.config.rewardReceiver ?? this.deps.l1TxUtils.getSenderAddress();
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
  // A same-nonce cancellation (a plain self-transfer) also mines successfully without sweeping anything; the
  // balance check in `reconcile` still sees a nonzero balance for that case and defers to re-sweep instead of
  // deleting the target.
  return state.receipt?.status === 'success';
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sweepLogFields(target: { sipa: EthAddress; token: EthAddress }): { sipa: string; token: string } {
  return {
    sipa: target.sipa.toString().toLowerCase(),
    token: target.token.toString().toLowerCase(),
  };
}
