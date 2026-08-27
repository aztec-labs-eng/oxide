import { EthAddress } from '@aztec/foundation/eth-address';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import { ErrorsAbi, IFPCFunderAbi, OperationExecutorAbi } from '@oxide/l1-contracts';

import {
  type ChainlinkPriceOracle,
  EXECUTOR_MIN_PAYOUT_CALLDATA_GAS,
  type L1SubmissionBatchSender,
  type L1SubmissionBatcher,
  L1SubmissionType,
  type RelayerL1TxUtils,
  type SentL1Tx,
  enqueueL1Submission,
} from '@atlatl/atlatl-js';
import { type Hex, encodeFunctionData } from 'viem';

export const DEFAULT_FPC_FUNDING_POLL_INTERVAL_MS = 60_000;

export interface FpcFunderCallerConfig {
  fpcFunder: EthAddress;
  /** OperationExecutor the call is wrapped in, so a raced call reverts on its payout floor. */
  executor: EthAddress;
  l1TxUtils: RelayerL1TxUtils;
  l1SubmissionBatcher?: L1SubmissionBatcher;
  priceOracle: ChainlinkPriceOracle;
  /** Call whenever the quote is nonzero, skipping the break-even check. */
  allowUnprofitable: boolean;
  pollIntervalMs?: number;
  logger?: Logger;
}

/**
 * Polls the FPCFunder's bounty quote and calls `swapAndDepositAsFeeJuice()` when the bounty covers the gas cost.
 * The call goes through the OperationExecutor with the break-even floor as `minPayout`.
 */
export class FpcFunderCaller {
  private readonly runningPromise: RunningPromise;
  private inputToken?: EthAddress;
  private retryNextBatch = false;

  private constructor(
    private readonly config: FpcFunderCallerConfig,
    private readonly log: Logger,
    pollIntervalMs: number,
  ) {
    this.runningPromise = new RunningPromise(() => this.runOnce(), this.log, pollIntervalMs);
  }

  static create(config: FpcFunderCallerConfig): FpcFunderCaller {
    const log = config.logger ?? createLogger('oxide-relayer:fpc-funder-caller');
    return new FpcFunderCaller(config, log, config.pollIntervalMs ?? DEFAULT_FPC_FUNDING_POLL_INTERVAL_MS);
  }

  public start(): void {
    if (!this.runningPromise.isRunning()) {
      this.log.info(`Starting FPC funder caller (funder ${this.config.fpcFunder})`);
      this.runningPromise.start();
    }
  }

  public async stop(): Promise<void> {
    await this.runningPromise.stop();
  }

  /** One poll cycle: quote, gate, and submit. Public so tests can drive it without the loop. */
  public async runOnce(): Promise<void> {
    const retry = this.retryNextBatch;
    this.retryNextBatch = false;
    const sent = await enqueueL1Submission(this.config.l1SubmissionBatcher, this.config.l1TxUtils, {
      kind: L1SubmissionType.FpcFunding,
      retry,
      submit: sender => this.prepareAndSubmit(sender),
    });
    if (!sent) {
      return;
    }
    try {
      await sent.settled;
    } catch (error) {
      this.retryNextBatch = true;
      throw error;
    }
  }

  private async prepareAndSubmit(sender: L1SubmissionBatchSender): Promise<SentL1Tx | undefined> {
    const l1TxUtils = this.config.l1TxUtils;
    const to = this.config.executor.toString();
    const inputToken = await this.getInputToken();

    let bounty: bigint;
    try {
      bounty = await this.quotePayout(inputToken);
    } catch (err) {
      // Below the fundable minimum the call reverts. That is the funder's idle state, not a fault.
      this.log.info('FPC funding simulation reverted; deferring', {
        event: 'fpc_funding_deferred',
        cause: 'simulation_reverted',
        error: errMessage(err),
      });
      return;
    }

    // Estimate against a zero floor: the execution path is identical, and estimation cannot be raced into
    // a revert by a bounty change between the quote and here.
    const estimatedGas = await l1TxUtils.estimateGas(l1TxUtils.getSenderAddress().toString(), {
      to,
      data: this.executeCalldata(inputToken, 0n),
    });
    // Non-zero `minPayout` costs extra calldata gas, so add it here.
    const gasLimit = estimatedGas + EXECUTOR_MIN_PAYOUT_CALLDATA_GAS;
    const price = await l1TxUtils.getGasPrice();

    let floor = 0n;
    if (!this.config.allowUnprofitable) {
      // Break-even for the exact tx being sent, in payout-token units. The bounty ramp is the margin: an
      // unprofitable call becomes profitable by waiting.
      floor = await this.config.priceOracle.weiToUSD(gasLimit * price.maxFeePerGas);
    }
    if (bounty < floor) {
      this.log.info('FPC funding deferred by bounty floor', {
        event: 'fpc_funding_deferred',
        cause: 'unprofitable',
        bounty: bounty.toString(),
        floor: floor.toString(),
      });
      return;
    }

    const sent = await sender.sendTransactionWithGasPrice(
      { to, data: this.executeCalldata(inputToken, floor) },
      { gasLimit },
      { maxFeePerGas: price.maxFeePerGas, maxPriorityFeePerGas: price.maxPriorityFeePerGas },
    );
    const { txHash, state } = sent;
    this.log.info('Submitted FPC funding call', {
      event: 'fpc_funding_submitted',
      txHash,
      nonce: state.nonce,
      bounty: bounty.toString(),
      minPayout: floor.toString(),
      gasLimit: gasLimit.toString(),
    });
    return sent;
  }

  /** `executor.execute(funder, swapAndDepositAsFeeJuice, inputToken, minPayout)` calldata. */
  private executeCalldata(inputToken: EthAddress, minPayout: bigint): Hex {
    return encodeFunctionData({
      abi: OperationExecutorAbi,
      functionName: 'execute',
      args: [
        this.config.fpcFunder.toString(),
        encodeFunctionData({ abi: IFPCFunderAbi, functionName: 'swapAndDepositAsFeeJuice' }),
        inputToken.toString(),
        minPayout,
      ],
    });
  }

  private async quotePayout(inputToken: EthAddress): Promise<bigint> {
    const { result } = await this.config.l1TxUtils.client.simulateContract({
      abi: [...OperationExecutorAbi, ...ErrorsAbi],
      address: this.config.executor.toString(),
      functionName: 'execute',
      args: [
        this.config.fpcFunder.toString(),
        encodeFunctionData({ abi: IFPCFunderAbi, functionName: 'swapAndDepositAsFeeJuice' }),
        inputToken.toString(),
        0n,
      ],
      account: this.config.l1TxUtils.getSenderAddress().toString(),
    });
    return result;
  }

  private async getInputToken(): Promise<EthAddress> {
    if (!this.inputToken) {
      const raw = await this.config.l1TxUtils.client.readContract({
        address: this.config.fpcFunder.toString(),
        abi: IFPCFunderAbi,
        functionName: 'inputToken',
      });
      this.inputToken = EthAddress.fromString(raw);
    }
    return this.inputToken;
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
