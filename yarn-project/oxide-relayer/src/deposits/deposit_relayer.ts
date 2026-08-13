import type { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { IL1TxStore } from '@aztec/ethereum/l1-tx-utils';
import type { ViemPublicClient } from '@aztec/ethereum/types';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import { PredicateScreener, type PredicateScreenerConfig } from '@oxide/atlatl-oxide/sanctions/index.js';
import type { PriceOracle } from '@oxide/atlatl-oxide/types.js';
import { OxidePortalContract, depositTokensFor } from '@oxide/l1-contracts';

import type { QueuedL1TxUtils } from '@atlatl/atlatl-js';

import type { DepositSubmissionConfig, ResolverScope } from '../cli/config.js';
import type { RelayerTelemetry } from '../relayer_telemetry.js';
import type { StateStore } from '../state/types.js';
import { DepositSyncer } from './deposit_syncer.js';
import { l1ChainIdToName, l2NetworkName } from './l1_utils.js';
import { ResolverRegistryReader } from './resolver_registry.js';
import { SIPASyncer } from './sipa_syncer.js';
import { DepositSweepSubmitter } from './submitter.js';

export const DEFAULT_DEPOSIT_POLL_INTERVAL_MS = 10_000;

export interface DepositRelayerConfig {
  node: AztecNode;
  publicClient: ViemPublicClient;
  /** Shared L1TxUtils for sweep submission; undefined runs the submitter read-only. */
  l1TxUtils?: QueuedL1TxUtils;
  l1TxStore?: IL1TxStore;
  store: StateStore;
  registry: EthAddress;
  sipaBroadcaster: AztecAddress;
  portal: EthAddress;
  rollupVersion: bigint;
  chainId: bigint;
  resolverScope: ResolverScope;
  resolverAllowlist: EthAddress[];
  /**
   * Deposit-sweep submission policy; `l1TxUtils`, `l1TxStore`, and `priceOracle` are required alongside it.
   * Undefined runs sync-only (no submitter): SIPAs and deposits are still discovered, but no gas estimation,
   * profitability check, or broadcast happens. This is the state when `DISABLE_SUBMISSION` is set.
   */
  depositSubmission?: DepositSubmissionConfig;
  priceOracle?: PriceOracle;
  /** Submit sweeps even when unprofitable; shared with the withdrawal processor's batching policy. */
  allowUnprofitable: boolean;
  /** Optional ceiling on `maxFeePerGas` (wei); sweeps above it are deferred. */
  maxFeePerGas?: bigint;
  /** When set, a PredicateScreener is created and sweeps to non-compliant sipa/recovery addresses are forbidden. */
  sanctionsScreening?: PredicateScreenerConfig;
  telemetry?: RelayerTelemetry;
  pollIntervalMs?: number;
  logger?: Logger;
}

/**
 * Syncs new SIPAs, checks if some deposits are waiting in known SIPAs to be relayed and then relays them.
 */
export class DepositRelayer {
  private readonly runningPromise: RunningPromise;

  private constructor(
    private readonly sipaSyncer: SIPASyncer,
    private readonly depositSyncer: DepositSyncer,
    /** Undefined runs sync-only: SIPAs and deposits are discovered but never swept. */
    private readonly submitter: DepositSweepSubmitter | undefined,
    private readonly telemetry: RelayerTelemetry | undefined,
    private readonly log: Logger,
    pollIntervalMs: number,
  ) {
    this.runningPromise = new RunningPromise(() => this.runOnce(), this.log, pollIntervalMs);
    this.telemetry?.watcherStarted('sipa_broadcaster');
    this.telemetry?.watcherStarted('l1_transfer_discovery');
  }

  static async create(config: DepositRelayerConfig): Promise<DepositRelayer> {
    const log = config.logger ?? createLogger('oxide-relayer:deposit-relayer');
    const l1Net = l1ChainIdToName(config.chainId);
    const l2Net = l2NetworkName(config.rollupVersion);

    const portal = new OxidePortalContract(config.publicClient, config.portal);
    const portalToken = await portal.getUnderlying();
    const tokens = depositTokensFor(config.chainId, portalToken);
    log.info(`Watching deposit tokens ${tokens.join(', ')} (portal underlying ${portalToken})`);

    let resolverReader: ResolverRegistryReader;
    if (config.resolverScope === 'allowlist') {
      resolverReader = new ResolverRegistryReader({
        publicClient: config.publicClient,
        registry: config.registry,
        scope: 'allowlist',
        allowlist: config.resolverAllowlist,
      });
    } else {
      resolverReader = new ResolverRegistryReader({
        publicClient: config.publicClient,
        registry: config.registry,
        scope: 'all',
      });
    }

    const sipaSyncer = new SIPASyncer({
      node: config.node,
      publicClient: config.publicClient,
      store: config.store,
      resolverReader,
      registry: config.registry,
      sipaBroadcaster: config.sipaBroadcaster,
      rollupVersion: config.rollupVersion,
      networkName: l2Net,
      logger: log.createChild('sipa-syncer'),
    });

    const depositSyncer = new DepositSyncer({
      publicClient: config.publicClient,
      store: config.store,
      tokens,
      chainId: config.chainId,
      networkName: l1Net,
      logger: log.createChild('deposit-syncer'),
    });

    let submitter: DepositSweepSubmitter | undefined;
    if (config.depositSubmission) {
      if (!config.l1TxUtils || !config.l1TxStore || !config.priceOracle) {
        throw new Error('deposit submission requires l1TxUtils, l1TxStore, and a priceOracle');
      }
      const screener = config.sanctionsScreening ? new PredicateScreener(config.sanctionsScreening) : undefined;
      submitter = new DepositSweepSubmitter({
        publicClient: config.publicClient,
        l1TxUtils: config.l1TxUtils,
        l1TxStore: config.l1TxStore,
        store: config.store,
        resolverReader,
        registry: config.registry,
        portal: config.portal,
        portalToken,
        priceOracle: config.priceOracle,
        chainId: config.chainId,
        allowUnprofitable: config.allowUnprofitable,
        maxFeePerGas: config.maxFeePerGas,
        config: config.depositSubmission,
        isCompliant: screener
          ? async ({ sipa, recoveryAddress }) =>
              (await screener.isCompliant(sipa)) && (await screener.isCompliant(recoveryAddress))
          : undefined,
        telemetry: config.telemetry,
        logger: log.createChild('deposit-submitter'),
      });
    }

    const pollIntervalMs = config.pollIntervalMs ?? DEFAULT_DEPOSIT_POLL_INTERVAL_MS;
    return new DepositRelayer(sipaSyncer, depositSyncer, submitter, config.telemetry, log, pollIntervalMs);
  }

  public start(): void {
    if (!this.runningPromise.isRunning()) {
      this.log.info(`Starting deposit relayer${this.submitter ? '' : ' (read-only)'}`);
      this.runningPromise.start();
    }
  }

  public async stop(): Promise<void> {
    if (this.runningPromise.isRunning()) {
      this.log.verbose(`Stopping deposit relayer`);
      await this.runningPromise.stop();
      this.log.info(`Stopped deposit relayer`);
    }
  }

  public isRunning(): boolean {
    return this.runningPromise.isRunning();
  }

  /** Run one full deposit poll cycle. Exposed for deterministic e2e tests and operator smoke checks. */
  public async runOnce(): Promise<void> {
    const sipasDiscovered = await this.sipaSyncer.runOnce();
    this.telemetry?.watcherPolled('sipa_broadcaster');
    const depositsObserved = await this.depositSyncer.runOnce();
    this.telemetry?.watcherPolled('l1_transfer_discovery');
    const sweepSummary = await this.submitter?.runOnce();
    const activity =
      sipasDiscovered > 0 ||
      depositsObserved > 0 ||
      (sweepSummary !== undefined &&
        (sweepSummary.submitted > 0 ||
          sweepSummary.confirmed > 0 ||
          sweepSummary.deferred > 0 ||
          sweepSummary.deleted > 0));
    if (activity) {
      this.log.info('Deposit poll cycle finished', {
        event: 'deposit_poll_cycle',
        sipasDiscovered,
        depositsObserved,
        readOnly: sweepSummary === undefined,
        sweepsSubmitted: sweepSummary?.submitted ?? 0,
        sweepsConfirmed: sweepSummary?.confirmed ?? 0,
        sweepsDeferred: sweepSummary?.deferred ?? 0,
        sweepsDropped: sweepSummary?.deleted ?? 0,
      });
    }
  }
}
