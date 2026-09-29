import {
  type FeesPerGas,
  type L1BlobInputs,
  type L1SignerSource,
  type L1TxConfig,
  type L1TxRequest,
  type L1TxState,
  L1TxUtils,
  type L1TxUtilsConfig,
  type SigningCallback,
  TxUtilsState,
  resolveSignerSource,
} from '@aztec-labs/ethereum/l1-tx-utils';
import type { ViemClient } from '@aztec-labs/ethereum/types';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import { randomBytes } from 'node:crypto';
import { type Hex, type TransactionReceipt, toHex, zeroHash } from 'viem';

const PROTECT_TX_STATUS_TIMEOUT_MS = 5_000;

/** A broadcast transaction and the monitor that observes its terminal result. */
export interface SentL1Tx {
  txHash: Hex;
  state: L1TxState;
  settled: Promise<TransactionReceipt>;
}

export interface ProtectTxStatus {
  status: string;
  simError?: string;
  isRevert?: boolean;
}

export interface RelayerL1TxUtilsOptions {
  client: ViemClient;
  address: EthAddress;
  signer: SigningCallback;
  config?: Partial<L1TxUtilsConfig>;
  protectTxStatusUrl?: string;
  /** Skip each send instead of signing and broadcasting it, and report it as mined. */
  disableSubmission?: boolean;
  /** Operator cap on `maxFeePerGas`, in wei. */
  maxFeePerGasCap?: bigint;
}

/**
 * L1 transaction utility for relayer flows that share one signer.
 *
 * Broadcasts are serialized for nonce safety, but transaction monitors do not block later broadcasts.
 */
export class RelayerL1TxUtils extends L1TxUtils {
  /** Resolves when the in-flight broadcast finishes. The next send waits on this, not on mining. */
  private lastBroadcast: Promise<void> = Promise.resolve();
  private gasPriceOverride: FeesPerGas | undefined;
  private readonly protectTxStatusUrl: string | undefined;
  private readonly disableSubmission: boolean;
  /**
   * Operator cap on `maxFeePerGas`, in wei. Each flow defers when the fee ceiling of its quote is above the cap.
   * The Aztec `maxGwei` is not used for this, because it clamps the fee ceiling below the market and sends anyway.
   */
  readonly maxFeePerGasCap: bigint | undefined;

  constructor(options: RelayerL1TxUtilsOptions) {
    super(options.client, options.address, options.signer, undefined, undefined, options.config, false);
    this.protectTxStatusUrl = options.protectTxStatusUrl;
    this.disableSubmission = options.disableSubmission ?? false;
    this.maxFeePerGasCap = options.maxFeePerGasCap;
  }

  isSubmissionDisabled(): boolean {
    return this.disableSubmission;
  }

  hasProtectTxStatusEndpoint(): boolean {
    return this.protectTxStatusUrl !== undefined;
  }

  async getProtectTxStatus(txHash: Hex): Promise<ProtectTxStatus | undefined> {
    if (!this.protectTxStatusUrl) {
      return undefined;
    }
    const response = await fetch(`${this.protectTxStatusUrl}${txHash}`, {
      signal: AbortSignal.timeout(PROTECT_TX_STATUS_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Protect tx-status request failed with HTTP ${response.status}`);
    }
    return (await response.json()) as ProtectTxStatus;
  }

  override getFeesPerGas(
    gasConfigOverrides?: L1TxUtilsConfig,
    isBlobTx: boolean = false,
    attempt: number = 0,
    previousFeesPerGas?: FeesPerGas,
  ): Promise<FeesPerGas> {
    if (this.gasPriceOverride && attempt === 0 && previousFeesPerGas === undefined) {
      return Promise.resolve(this.gasPriceOverride);
    }
    return super.getFeesPerGas(gasConfigOverrides, isBlobTx, attempt, previousFeesPerGas);
  }

  override sendTransaction(
    request: L1TxRequest,
    gasConfigOverrides?: L1TxConfig,
    blobInputs?: L1BlobInputs,
    stateChange?: TxUtilsState,
  ): Promise<SentL1Tx> {
    if (this.disableSubmission) {
      return this.skipSend(request, gasConfigOverrides);
    }
    return this.sendInOrder(() => super.sendTransaction(request, gasConfigOverrides, blobInputs, stateChange));
  }

  sendTransactionWithGasPrice(
    request: L1TxRequest,
    gasConfigOverrides: L1TxConfig | undefined,
    gasPrice: FeesPerGas,
  ): Promise<SentL1Tx> {
    if (this.disableSubmission) {
      return this.skipSend(request, gasConfigOverrides, gasPrice);
    }
    return this.sendInOrder(async () => {
      this.gasPriceOverride = gasPrice;
      try {
        return await super.sendTransaction(request, gasConfigOverrides);
      } finally {
        this.gasPriceOverride = undefined;
      }
    });
  }

  /**
   * Broadcasts one transaction after the previous broadcast, then returns while the monitor still runs.
   * A failed broadcast also releases the next sender.
   */
  private async sendInOrder(broadcast: () => Promise<{ txHash: Hex; state: L1TxState }>): Promise<SentL1Tx> {
    const previousBroadcast = this.lastBroadcast;
    let markBroadcastDone = () => {};
    this.lastBroadcast = new Promise<void>(resolve => {
      markBroadcastDone = resolve;
    });

    await previousBroadcast;
    try {
      const { txHash, state } = await broadcast();
      const settled = this.monitorTransaction(state);
      // Callers observe monitor failures through `settled`. This catch only prevents an unhandled rejection.
      void settled.catch(() => {});
      return { txHash, state, settled };
    } finally {
      markBroadcastDone();
    }
  }

  /**
   * The send when submission is disabled. The callers already simulated the tx, so we just skip.
   * We return a fake receipt of a successful tx. We cannot know the gas that the tx uses or its gas price, so the
   * receipt uses the gas limit and `maxFeePerGas`: the most that the tx can cost.
   */
  private async skipSend(
    request: L1TxRequest,
    gasConfigOverrides: L1TxConfig | undefined,
    gasPrice?: FeesPerGas,
  ): Promise<SentL1Tx> {
    const price = gasPrice ?? (await this.getFeesPerGas(gasConfigOverrides));
    const gasLimit = gasConfigOverrides?.gasLimit ?? 0n;
    const txHash = toHex(randomBytes(32));
    const now = new Date();
    const state: L1TxState = {
      id: 0,
      txHashes: [txHash],
      cancelTxHashes: [],
      gasLimit,
      feesPerGas: price,
      txConfigOverrides: gasConfigOverrides ?? {},
      request,
      status: TxUtilsState.MINED,
      nonce: 0,
      sentAtL1Ts: now,
      lastSentAtL1Ts: now,
      blobInputs: undefined,
    };
    const receipt: TransactionReceipt = {
      status: 'success',
      type: 'eip1559',
      transactionHash: txHash,
      transactionIndex: 0,
      blockHash: zeroHash,
      blockNumber: 0n,
      from: this.getSenderAddress().toString(),
      to: request.to,
      contractAddress: null,
      gasUsed: gasLimit,
      cumulativeGasUsed: gasLimit,
      effectiveGasPrice: price.maxFeePerGas,
      logs: [],
      logsBloom: `0x${'00'.repeat(256)}`,
    };
    return { txHash, state, settled: Promise.resolve(receipt) };
  }
}

export function createRelayerL1TxUtils(
  wallet: L1SignerSource,
  config?: Partial<L1TxUtilsConfig>,
  protectTxStatusUrl?: string,
  disableSubmission?: boolean,
  maxFeePerGasCap?: bigint,
): RelayerL1TxUtils {
  const { client, address, signingCallback } = resolveSignerSource(wallet);
  return new RelayerL1TxUtils({
    client,
    address,
    signer: signingCallback,
    config: { ...config, cancelTxOnTimeout: false },
    protectTxStatusUrl,
    disableSubmission,
    maxFeePerGasCap,
  });
}

/** True when `maxFeePerGas` is above the operator cap of `l1TxUtils`. Always false when no cap is set. */
export function isAboveMaxFeePerGas(l1TxUtils: Pick<RelayerL1TxUtils, 'maxFeePerGasCap'>, maxFeePerGas: bigint) {
  return l1TxUtils.maxFeePerGasCap !== undefined && maxFeePerGas > l1TxUtils.maxFeePerGasCap;
}
