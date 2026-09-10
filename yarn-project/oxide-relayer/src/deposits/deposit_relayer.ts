import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { ViemPublicClient } from '@aztec/ethereum/types';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import type { PredicateScreenerConfig } from '@oxide/atlatl-oxide/sanctions/index.js';
import { OxidePortalContract, SipaIntent, depositTokensFor, readSIPAImplementation } from '@oxide/l1-contracts';
import type { SanctionsList } from '@oxide/watcher-lib/sanctions';

import type { ChainlinkPriceOracle, L1SubmissionBatcher, RelayerL1TxUtils } from '@atlatl/atlatl-js';

import type { DepositSubmissionConfig, ResolverScope } from '../cli/config.js';
import type { RelayerTelemetry } from '../relayer_telemetry.js';
import type { StateStore } from '../state/types.js';
import { DepositSyncer } from './deposit_syncer.js';
import { l1ChainIdToName, l2NetworkName } from './l1_utils.js';
import { ResolverRegistryReader } from './resolver_registry.js';
import { createSipaScreener } from './sipa_screening.js';
import { SIPASyncer } from './sipa_syncer.js';
import { DepositSweepSubmitter } from './submitter.js';

export const DEFAULT_DEPOSIT_POLL_INTERVAL_MS = 10_000;

/** Roughly 7 days of 12s L1 blocks: ~500x the funding-to-discovery lag a SIPA actually takes. */
export const DEFAULT_FUNDER_LOOKBACK_BLOCKS = 50_400n;

/** Blocks per `eth_getLogs` call for deposit discovery and funder screening. Bounded by what the L1 RPC accepts. */
export const DEFAULT_LOG_SCAN_WINDOW = 1_000n;

export interface DepositRelayerConfig {
  node: AztecNode;
  publicClient: ViemPublicClient;
  /** Shared L1TxUtils for sweep submission; undefined runs the submitter read-only. */
  l1TxUtils?: RelayerL1TxUtils;
  l1SubmissionBatcher?: L1SubmissionBatcher;
  store: StateStore;
  /** NameRegistry the deployment was built against. */
  registry: EthAddress;
  /** AccountMetadataRegistry the deployment was built against; resolver-operator records are read from it. */
  accountMetadataRegistry: EthAddress;
  /** SIPAFactory — SIPA address derivation and sweep deploys target it. */
  sipaFactory: EthAddress;
  /** The DepositGateway this deployment serves; the key its intent implementations are filed under. */
  depositGateway: EthAddress;
  sipaBroadcaster: AztecAddress;
  portal: EthAddress;
  rollupVersion: bigint;
  chainId: bigint;
  resolverScope: ResolverScope;
  resolverAllowlist: EthAddress[];
  /**
   * Deposit-sweep submission policy; `l1TxUtils` is required alongside it.
   * Undefined runs sync-only (no submitter): SIPAs and deposits are still discovered, but no gas estimation,
   * profitability check, or broadcast happens. This is the state when `DISABLE_SUBMISSION` is set.
   */
  depositSubmission?: DepositSubmissionConfig;
  depositSubsidyManager: EthAddress;
  priceOracle: ChainlinkPriceOracle;
  /** Submit sweeps even when unprofitable; shared with the withdrawal processor's batching policy. */
  allowUnprofitable: boolean;
  sanctionsList: SanctionsList;
  /** Blocks of funder history read below a SIPA's discovery block when screening its sweep. */
  funderLookbackBlocks?: bigint;
  /** Blocks per `eth_getLogs` call; lower it for an L1 RPC with a tighter span limit. */
  logScanWindow?: bigint;
  /** When set, a PredicateScreener is created and sweeps to non-compliant sipa/recovery addresses are forbidden. */
  predicate?: PredicateScreenerConfig;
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

    const logScanWindow = config.logScanWindow ?? DEFAULT_LOG_SCAN_WINDOW;
    let resolverReader: ResolverRegistryReader;
    if (config.resolverScope === 'allowlist') {
      resolverReader = new ResolverRegistryReader({
        publicClient: config.publicClient,
        registry: config.registry,
        accountMetadataRegistry: config.accountMetadataRegistry,
        scope: 'allowlist',
        allowlist: config.resolverAllowlist,
      });
    } else {
      resolverReader = new ResolverRegistryReader({
        publicClient: config.publicClient,
        registry: config.registry,
        accountMetadataRegistry: config.accountMetadataRegistry,
        scope: 'all',
        logScanWindow,
      });
    }

    // The intent implementations are per gateway, this relayer serves exactly one, and a gateway's pointer is
    // written once — so one read at startup pins the pair it sweeps for, for as long as the gateway lives.
    const factory = config.sipaFactory.toString();
    const gateway = config.depositGateway.toString();
    const blessedSIPAImplementations = (
      await Promise.all([
        readSIPAImplementation(config.publicClient, factory, gateway, SipaIntent.Deposit),
        readSIPAImplementation(config.publicClient, factory, gateway, SipaIntent.Registration),
      ])
    ).map(EthAddress.fromString);

    const sipaSyncer = new SIPASyncer({
      node: config.node,
      publicClient: config.publicClient,
      store: config.store,
      resolverReader,
      registry: config.registry,
      sipaFactory: config.sipaFactory,
      sipaBroadcaster: config.sipaBroadcaster,
      blessedSIPAImplementations,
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
      logWindow: logScanWindow,
      sanctionsList: config.sanctionsList,
      telemetry: config.telemetry,
      logger: log.createChild('deposit-syncer'),
    });

    let submitter: DepositSweepSubmitter | undefined;
    if (config.depositSubmission) {
      if (!config.l1TxUtils) {
        throw new Error('deposit submission requires l1TxUtils');
      }
      submitter = new DepositSweepSubmitter({
        publicClient: config.publicClient,
        l1TxUtils: config.l1TxUtils,
        l1SubmissionBatcher: config.l1SubmissionBatcher,
        store: config.store,
        resolverReader,
        sipaFactory: config.sipaFactory,
        portalToken,
        depositSubsidyManager: config.depositSubsidyManager,
        priceOracle: config.priceOracle,
        chainId: config.chainId,
        allowUnprofitable: config.allowUnprofitable,
        config: config.depositSubmission,
        sipaScreener: createSipaScreener({
          sanctionsList: config.sanctionsList,
          publicClient: config.publicClient,
          store: config.store,
          tokens,
          lookbackBlocks: config.funderLookbackBlocks ?? DEFAULT_FUNDER_LOOKBACK_BLOCKS,
          logScanWindow,
          predicate: config.predicate,
        }),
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
          sweepSummary.deferredChanged > 0 ||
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
