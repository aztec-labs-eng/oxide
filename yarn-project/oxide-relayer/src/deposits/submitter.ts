import { EthAddress } from '@aztec/aztec.js/addresses';
import { MULTI_CALL_3_ADDRESS } from '@aztec/ethereum/contracts';
import type { ViemPublicClient } from '@aztec/ethereum/types';
import { TimeoutError } from '@aztec/foundation/error';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { DateProvider } from '@aztec/foundation/timer';

import {
  OxidePortalAbi,
  PoolAbi,
  TestERC20Abi,
  decodeIntentPayload,
  decodeRegistrationProofs,
  readSipaSwept,
} from '@oxide/l1-contracts';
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
import {
  type Abi,
  type Hex,
  type TransactionReceipt,
  decodeErrorResult,
  decodeFunctionResult,
  erc20Abi,
  getAbiItem,
  multicall3Abi,
  parseEventLogs,
} from 'viem';

import type { DepositSubmissionConfig } from '../cli/config.js';
import type { RelayerDeferReason, RelayerTelemetry } from '../relayer_telemetry.js';
import type {
  KnownSIPA,
  PendingSIPASweep,
  PendingSIPASweepReason,
  StateStore,
  TerminalSIPAReason,
} from '../state/types.js';
import { isContractDeployed } from './multicall.js';
import {
  type ProfitEvaluation,
  computeProfitAwareMaxFeePerGas,
  estimateDepositReward,
  evaluateProfit,
} from './profitability.js';
import type { ResolverPoolSet, ResolverRegistryReader } from './resolver_registry.js';
import { type SweepCall, buildSweepCall } from './sweep_calldata.js';

/** `IDepositPool.rollupVersion()`; sweeps revalidate the pool still pins the SIPA's rollup version. */
const DepositPoolAbi = [
  { type: 'function', name: 'rollupVersion', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint32' }] },
] as const;

const PoolDepositBelowFeeError = getAbiItem({ abi: PoolAbi, name: 'Pool__DepositBelowFee' });
const OxidePortalAmountNotAboveFpcFundingCutError = getAbiItem({
  abi: OxidePortalAbi,
  name: 'OxidePortal__AmountNotAboveFpcFundingCut',
});
const SweepErrorsAbi = [
  { type: 'error', name: 'AccountRegistry__DomainAuthExpired', inputs: [] },
  { type: 'error', name: 'RegistrationController__TermsExpired', inputs: [] },
  {
    type: 'error',
    name: 'Pool__DepositBelowFee',
    inputs: [{ type: 'uint256' }, { type: 'uint256' }],
  },
  {
    type: 'error',
    name: 'OxidePortal__AmountNotAboveFpcFundingCut',
    inputs: [{ type: 'uint256' }, { type: 'uint256' }],
  },
] as const satisfies Abi;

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
  /** Registration SIPA implementation. Its payload has expiring domain authorizations. */
  registrationSIPAImplementation?: EthAddress;
  portal: EthAddress;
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
  private readonly backgroundSummary: SweepRunSummary = { confirmed: 0, submitted: 0, deleted: 0, deferred: 0 };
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

    this.log.info('Processing due deposit sweeps', {
      event: 'deposit_sweep_poll',
      dueCount: due.length,
    });

    const pools = await this.deps.resolverReader.inScopePools();
    const prepared: PreparedSweep[] = [];
    const batchSize = this.deps.config.batchSize;
    for (const target of due) {
      if (prepared.length >= batchSize) {
        break;
      }
      const sweep = await this.prepareTarget(target, pools, summary);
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
    return summary;
  }

  private async prepareTarget(
    target: PendingSIPASweep,
    pools: ResolverPoolSet,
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
    if (known.terminalAt) {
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

    const terminalReason = await this.expiredRegistrationReason(known);
    if (terminalReason) {
      this.log.info('Registration authorization expired; stopping sweep retries until its payload changes', {
        event: 'deposit_sweep_dropped',
        cause: terminalReason,
        ...sweepLogFields(target),
      });
      await this.deps.store.markKnownSIPATerminal(target.sipa, terminalReason);
      summary.deleted++;
      return;
    }

    // The cached scope check costs nothing; the screen behind it can scan the chain. Cheap gate first.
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
      await this.defer(target, undefined, summary);
      return;
    }

    const call = this.buildCall(known, target, deployed);
    const sender = this.txSenderAddress();

    let gasLimit: bigint;
    try {
      gasLimit = await this.estimateGas(call, sender);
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
        const diagnostic = await this.diagnoseSweepRevert(known, target, deployed, sender);
        this.log.warn('Sweep gas estimation failed; deferring', {
          event: 'deposit_sweep_deferred',
          cause: 'gas_estimate_failed',
          error: errMessage(err),
          rpcCode: rpcErrorCode(err),
          httpStatus: httpStatus(err),
          revertData: diagnostic?.revertData ?? revertData(err),
          innerError: diagnostic?.innerError,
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
        // Submitting regardless of profit skips the reward quote entirely, so there is nothing to evaluate.
        profit = { ok: true };
      } else {
        const reward = await estimateDepositReward(
          {
            publicClient: this.deps.publicClient,
            portal: this.deps.portal,
            depositSubsidyManager: this.deps.depositSubsidyManager,
          },
          { sentToken: target.token, portalToken: this.deps.portalToken },
          known.depositFeeStore,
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
      await this.defer(target, undefined, summary);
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
      // A TimeoutError is the relay's normal drop outcome; other monitor errors are ambiguous. Either way the
      // chain is the source of truth: back off and re-evaluate from the balance and swept flag next poll.
      this.log.warn('Deposit sweep tx finished without success; will retry', {
        event: 'deposit_sweep_failed',
        txHash,
        nonce: state.nonce,
        error: errMessage(err),
        ...sweepLogFields(target),
      });
      // An expired tx died for free in the private relay, so no gas is spent to record here.
      this.deps.telemetry?.sweepOutcome('failed');
      this.retryNextBatch = true;
      await this.defer(target, undefined, summary, {
        countDeferred: false,
        backoffMs: err instanceof TimeoutError ? 0 : undefined,
      });
      return;
    }
    if (receipt.status !== 'success') {
      // A mined revert cannot happen through a revert-protected relay; this is the dev/test path.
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
      summary.deleted++;
      this.deps.telemetry?.sweepOutcome('blocked');
      return false;
    }
    return true;
  }

  private buildCall(
    known: KnownSIPA,
    target: PendingSIPASweep,
    deployed: boolean,
    allowFailure: boolean = false,
  ): SweepCall {
    // The intent is opaque to the relayer: decode `(intentData, proofs)` out of the stored payload and feed them
    // straight to `sweep`. The SIPA base re-checks `keccak256(intentData) == intentHash` and the impl decodes the rest.
    const { intentData, proofs } = decodeIntentPayload(`0x${known.intentPayload.toString('hex')}` as Hex);
    return buildSweepCall({
      deployed,
      sipaFactory: this.deps.sipaFactory,
      sipa: target.sipa,
      multicall3: MULTICALL3_ADDRESS,
      allowFailure,
      deployArgs: {
        implementation: known.implementation.toString(),
        intentHash: known.intentHash.toString(),
        recoveryAddress: known.recoveryAddress.toString(),
        rollupVersion: known.rollupVersion,
        depositPool: known.depositPool.toString(),
        depositFeeStore: known.depositFeeStore.toString(),
        resweepable: known.resweepable,
      },
      sweepArgs: {
        token: target.token.toString(),
        relayer: this.relayerAddress().toString(),
        subsidyManager: this.deps.depositSubsidyManager.toString(),
        intentData,
        proofs,
      },
    });
  }

  private async estimateGas(call: SweepCall, sender: EthAddress): Promise<bigint> {
    // The relayer runs L1TxUtils with no gas limit buffer, so this estimate is both the limit the sweep is sent
    // with and the gas the profit check prices.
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

  private async expiredRegistrationReason(known: KnownSIPA): Promise<TerminalSIPAReason | undefined> {
    if (
      !this.deps.registrationSIPAImplementation ||
      !known.implementation.equals(this.deps.registrationSIPAImplementation)
    ) {
      return undefined;
    }

    try {
      const { proofs } = decodeIntentPayload(`0x${known.intentPayload.toString('hex')}` as Hex);
      const { domainAuth, signedTerms } = decodeRegistrationProofs(proofs);
      const { timestamp } = await this.deps.publicClient.getBlock({ blockTag: 'latest' });
      if (signedTerms.signature !== '0x' && timestamp > signedTerms.deadline) {
        return 'terms_expired';
      }
      return timestamp > domainAuth.deadline ? 'domain_auth_expired' : undefined;
    } catch (err) {
      this.log.debug('Could not inspect registration authorization expiry', {
        error: errMessage(err),
        sipa: known.sipa.toString().toLowerCase(),
      });
      return undefined;
    }
  }

  private async diagnoseSweepRevert(
    known: KnownSIPA,
    target: PendingSIPASweep,
    deployed: boolean,
    sender: EthAddress,
  ): Promise<{ revertData?: Hex; innerError?: string } | undefined> {
    try {
      const diagnosticCall = this.buildCall(known, target, deployed, true);
      const response = await this.deps.publicClient.call({
        account: sender.toString(),
        to: diagnosticCall.to,
        data: diagnosticCall.data,
      });
      if (deployed) {
        return undefined;
      }
      const results = decodeFunctionResult({
        abi: multicall3Abi,
        functionName: 'aggregate3',
        data: response.data ?? '0x',
      }) as readonly { success: boolean; returnData: Hex }[];
      const failure = results.find(result => !result.success);
      if (!failure) {
        return undefined;
      }
      return { revertData: failure.returnData, innerError: decodeSweepError(failure.returnData) };
    } catch (err) {
      const data = revertData(err);
      return data === undefined ? undefined : { revertData: data, innerError: decodeSweepError(data) };
    }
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
    opts: { countDeferred?: boolean; backoffMs?: number; deferReason?: RelayerDeferReason } = {},
  ): Promise<void> {
    const now = this.now();
    await this.deps.store.updatePendingSIPASweepRetry(
      { sipa: target.sipa, token: target.token },
      {
        lastCheckedAt: now,
        nextCheckAt: new Date(now.getTime() + (opts.backoffMs ?? this.deps.config.retryBackoffMs)),
        lastReason: reason,
      },
    );
    summary.deferred++;
    // A terminal-failure retry (countDeferred: false) is already counted as 'failed'; only count genuine defers.
    if (opts.countDeferred !== false) {
      this.deps.telemetry?.sweepOutcome('deferred', opts.deferReason ?? reason ?? 'other');
    }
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
    if (current.data?.errorName === PoolDepositBelowFeeError.name) {
      return 'below_fee';
    }
    if (current.data?.errorName === OxidePortalAmountNotAboveFpcFundingCutError.name) {
      return 'below_fpc_cut';
    }
  }
  return undefined;
}

function decodeSweepError(data: Hex): string | undefined {
  if (data === '0x') {
    return undefined;
  }
  try {
    return decodeErrorResult({ abi: SweepErrorsAbi, data }).errorName;
  } catch {
    return undefined;
  }
}

function revertData(error: unknown): Hex | undefined {
  const value = errorProperty(error, 'data');
  return typeof value === 'string' && value.startsWith('0x') ? (value as Hex) : undefined;
}

function rpcErrorCode(error: unknown): number | undefined {
  const value = errorProperty(error, 'code');
  return typeof value === 'number' ? value : undefined;
}

function httpStatus(error: unknown): number | undefined {
  const value = errorProperty(error, 'status');
  return typeof value === 'number' ? value : undefined;
}

function errorProperty(error: unknown, property: 'code' | 'data' | 'status'): unknown {
  for (let current: unknown = error; current && typeof current === 'object'; current = errorCause(current)) {
    const value = (current as Record<string, unknown>)[property];
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function errorCause(error: object): unknown {
  return (error as { cause?: unknown }).cause;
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
