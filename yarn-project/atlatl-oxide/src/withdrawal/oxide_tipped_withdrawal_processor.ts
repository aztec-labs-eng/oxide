import { RollupContract } from '@aztec/ethereum/contracts';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { TeeSigner } from '@oxide/oxide-lib/types.js';

import { ChainlinkPriceOracle } from '@atlatl/atlatl-js/chainlink_price_oracle.js';
import type { L1SubmissionBatcher } from '@atlatl/atlatl-js/l1_submission_batcher.js';
import type { RelayerL1TxUtils } from '@atlatl/atlatl-js/relayer_l1_tx_utils.js';
import {
  JobSubmitterOptions,
  PortalAdaptor,
  PortalConfig,
  TxSourceOptions,
  WithdrawalJobStore,
  WithdrawalPolicy,
  WithdrawalPortalContext,
  WithdrawalProcessor,
  type WithdrawalProcessorCreateOptions,
  omitUndefined,
} from '@atlatl/atlatl-js/withdrawal_processor/index.js';

import { PredicateScreener, PredicateScreenerConfig } from '../sanctions/predicate_screener.js';
import { SanctionsFilteringAdaptor } from './sanctions_filtering_adaptor.js';
import { WithdrawalAdaptor } from './withdrawal_adaptor.js';

export interface OxideTippedWithdrawalProcessorConfig {
  node: AztecNode;
  portalAddress: EthAddress;
  // OperationExecutor checks each exit's realized reward against minPayout.
  operationExecutor: EthAddress;
  plainWithdrawalExecutor?: EthAddress;
  /** Optional manager the canonical plain executor claims subsidy from. */
  plainWithdrawalSubsidyManager?: EthAddress;
  resolveWithdrawalPayload?: (contentHash: Fr, userPayloadHash: Fr) => Promise<Buffer | undefined>;
  teeSigner: TeeSigner;
  l1TxUtils: RelayerL1TxUtils;
  l1SubmissionBatcher?: L1SubmissionBatcher;
  priceOracle: ChainlinkPriceOracle;
  withdrawalPolicy?: Partial<WithdrawalPolicy>;
  // Submit withdrawals even when the reward does not cover gas.
  allowUnprofitable: boolean;
  txSourceOptions?: TxSourceOptions;
  jobSubmitterOptions?: JobSubmitterOptions;
  // When set, withdrawals to recipients failing the Predicate managed policy are screened out before submission.
  sanctionsScreening?: PredicateScreenerConfig;
  // Times a job may be re-queued after a failed build or submission before it is dropped.
  maxRetries?: number;
  // How long a Portal whose proven set did not change is left alone after a declined evaluation.
  deferralBackoffMs?: number;
  // Build the persistent job store for a portal. Defaults to an in-memory store lost on restart.
  createStore?: (portal: WithdrawalPortalContext) => WithdrawalJobStore | Promise<WithdrawalJobStore>;
  onError?: (error: unknown) => void | Promise<void>;
  // Observability hook, invoked once per attempted exit.
  onJobReconciled?: WithdrawalProcessorCreateOptions['onJobReconciled'];
}

export class OxideTippedWithdrawalProcessor {
  private constructor(
    readonly processor: WithdrawalProcessor,
    private readonly withdrawalAdaptor: WithdrawalAdaptor,
  ) {}

  static async create(config: OxideTippedWithdrawalProcessorConfig): Promise<OxideTippedWithdrawalProcessor> {
    const client = config.l1TxUtils.client;
    const portalContract = new OxidePortalContract(client, config.portalAddress);
    const rollup = new RollupContract(client, await portalContract.getRollup());
    const [l2Portal, token] = await Promise.all([portalContract.getL2Portal(), portalContract.getUnderlying()]);
    const context: WithdrawalPortalContext = {
      l1Portal: config.portalAddress,
      l2Portal,
      token,
    };

    const withdrawalAdaptor = await WithdrawalAdaptor.create(
      config.node,
      portalContract,
      rollup,
      config.teeSigner,
      config.plainWithdrawalExecutor?.toString() ?? EthAddress.ZERO.toString(),
      config.operationExecutor.toString(),
      config.plainWithdrawalSubsidyManager ?? EthAddress.ZERO,
      config.resolveWithdrawalPayload ?? (() => Promise.resolve(undefined)),
    );
    let adaptor: PortalAdaptor = withdrawalAdaptor;
    if (config.sanctionsScreening) {
      const screener = new PredicateScreener(config.sanctionsScreening);
      adaptor = new SanctionsFilteringAdaptor(adaptor, address => screener.isCompliant(address));
    }

    const portalConfig: PortalConfig = {
      context,
      adaptor,
      policy: omitUndefined(config.withdrawalPolicy ?? {}),
    };

    const processor = await WithdrawalProcessor.create({
      node: config.node,
      operationExecutor: config.operationExecutor,
      portals: [portalConfig],
      l1TxUtils: config.l1TxUtils,
      l1SubmissionBatcher: config.l1SubmissionBatcher,
      priceOracle: config.priceOracle,
      allowUnprofitable: config.allowUnprofitable,
      txSourceOptions: config.txSourceOptions,
      jobSubmitterOptions: config.jobSubmitterOptions,
      maxRetries: config.maxRetries,
      deferralBackoffMs: config.deferralBackoffMs,
      store: await config.createStore?.(context),
      onError: config.onError,
      onJobReconciled: config.onJobReconciled,
    });
    return new OxideTippedWithdrawalProcessor(processor, withdrawalAdaptor);
  }

  start(): Promise<void> {
    return this.processor.start();
  }

  async stop(): Promise<void> {
    this.withdrawalAdaptor.stop();
    await this.processor.stop();
  }
}
