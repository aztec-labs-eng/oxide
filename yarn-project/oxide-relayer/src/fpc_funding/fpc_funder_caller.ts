import { EthAddress } from '@aztec/foundation/eth-address';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import type { PriceOracle } from '@oxide/atlatl-oxide/types.js';
import { IFPCFunderAbi, OperationExecutorAbi } from '@oxide/l1-contracts';

import type { QueuedL1TxUtils } from '@atlatl/atlatl-js';
import { type Hex, encodeFunctionData } from 'viem';

export const DEFAULT_FPC_FUNDING_POLL_INTERVAL_MS = 60_000;

export interface FpcFunderCallerConfig {
  fpcFunder: EthAddress;
  /** OperationExecutor the call is wrapped in, so a raced call reverts on its payout floor. */
  executor: EthAddress;
  l1TxUtils: QueuedL1TxUtils;
  priceOracle: PriceOracle;
  /** Call whenever the quote is nonzero, skipping the break-even check. */
  allowUnprofitable: boolean;
  /** Optional ceiling on `maxFeePerGas` (wei); calls above it are deferred. */
  maxFeePerGas?: bigint;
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
    const [, bounty] = await this.readQuote();
    // A zero bounty means the balance is below the fundable minimum: the call would revert.
    if (bounty === 0n) {
      return;
    }

    const l1TxUtils = this.config.l1TxUtils;
    const to = this.config.executor.toString();
    const inputToken = await this.getInputToken();
    // Estimate against a zero floor: the execution path is identical, and estimation cannot be raced into
    // a revert by a bounty change between the quote and here.
    const gasLimit = await l1TxUtils.estimateGas(l1TxUtils.getSenderAddress().toString(), {
      to,
      data: this.executeCalldata(inputToken, 0n),
    });
    const price = await l1TxUtils.getGasPrice();

    if (this.config.maxFeePerGas !== undefined && price.maxFeePerGas > this.config.maxFeePerGas) {
      this.log.info('FPC funding deferred by gas price cap', {
        event: 'fpc_funding_deferred',
        cause: 'gas_too_high',
        maxFeePerGas: price.maxFeePerGas.toString(),
      });
      return;
    }

    let floor = 0n;
    if (!this.config.allowUnprofitable) {
      // Break-even for the exact tx being sent, in input-token units, rounded up. The bounty ramp is the
      // margin: an unprofitable call becomes profitable by waiting.
      floor = await this.config.priceOracle.getTokenAmountForNative(inputToken, gasLimit * price.maxFeePerGas, true);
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

    const { txHash, state } = await l1TxUtils.sendTransactionWithGasPrice(
      { to, data: this.executeCalldata(inputToken, floor) },
      { gasLimit },
      { maxFeePerGas: price.maxFeePerGas, maxPriorityFeePerGas: price.maxPriorityFeePerGas },
    );
    this.log.info('Submitted FPC funding call', {
      event: 'fpc_funding_submitted',
      txHash,
      nonce: state.nonce,
      bounty: bounty.toString(),
      minPayout: floor.toString(),
      gasLimit: gasLimit.toString(),
    });
    // Wait for the tx to settle so the next poll quotes post-call state and cannot double-submit.
    await l1TxUtils.monitor(state); // TODO(alvaro): Make sure this works under flashbots conditions.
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

  private readQuote(): Promise<readonly [bigint, bigint]> {
    return this.config.l1TxUtils.client.readContract({
      address: this.config.fpcFunder.toString(),
      abi: IFPCFunderAbi,
      functionName: 'quoteBounty',
    });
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
