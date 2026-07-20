import { L1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { Logger, createLogger } from '@aztec/foundation/log';
import { SerialQueue } from '@aztec/foundation/queue';
import { sleep } from '@aztec/foundation/sleep';

import { PoolAbi } from '@oxide/l1-contracts';
import { PoolContract, ProverClaim, RewardFloors, toProverClaimArgs } from '@oxide/l1-contracts/pool.js';

import { type Hex, encodeFunctionData } from 'viem';

import { ProverPortalConfig } from '../prover_claim_lib/index.js';

const DEFAULT_CONFIRMATION_POLL_INTERVAL_MS = 2_000;

export interface BatchPublisherOptions {
  pool: PoolContract;
  l1TxUtils: L1TxUtils;
  // Block depth a claim tx must reach before its `confirmed` promise resolves. 0n confirms at the first mined receipt
  // (dev/e2e).
  confirmations: bigint;
  confirmationPollIntervalMs?: number;
  log?: Logger;
}

type MinedReceipt = { blockNumber: bigint; transactionHash: Hex; status: 'success' | 'reverted' };

export class BatchPublisher {
  private readonly queue = new SerialQueue();
  private readonly log: Logger;
  private stopped = false;
  // Confirmations are observed serially in submission order; an earlier failure poisons every later `confirmed`.
  private confirmationChain: Promise<void> = Promise.resolve();

  constructor(private readonly options: BatchPublisherOptions) {
    this.log = options.log ?? createLogger('atlatl:batch-publisher');
  }

  start(): void {
    this.queue.start();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.queue.cancel();
  }

  // Resolves once the tx is MINED; submission stays serial so batch N+1 estimates against the state batch N left.
  // The returned `confirmed` resolves once the tx is `confirmations` deep.
  async publish(
    portal: ProverPortalConfig,
    claims: ProverClaim[],
    floors: RewardFloors,
  ): Promise<{ confirmed: Promise<void> }> {
    const receipt = await this.queue.put(() => this.submit(portal, claims, floors));
    this.confirmationChain = this.confirmationChain.then(() => this.awaitConfirmations(receipt));
    const confirmed = this.confirmationChain;
    // Keep an abandoned chain from surfacing as an unhandled rejection; the returned promise still rejects for callers.
    void confirmed.catch(() => {});
    return { confirmed };
  }

  private async submit(portal: ProverPortalConfig, claims: ProverClaim[], floors: RewardFloors): Promise<MinedReceipt> {
    const args = [
      portal.context.l1Portal.toString(),
      portal.context.subsidyManager.toString(),
      claims.map(toProverClaimArgs),
      floors,
    ] as const;

    const contract = this.options.pool.getContract();
    const account = this.options.l1TxUtils.getSenderAddress().toString();

    // Simulate first so a batch that would revert fails before we spend gas.
    await contract.simulate.processProverClaims(args, { account });
    const data: Hex = encodeFunctionData({ abi: PoolAbi, functionName: 'processProverClaims', args });

    this.log.info(`Submitting ${claims.length} prover claim(s) for portal ${portal.context.l1Portal}`);
    const { receipt } = await this.options.l1TxUtils.sendAndMonitorTransaction({
      to: this.options.pool.address.toString(),
      data,
    });
    return receipt;
  }

  // Wait until the mined tx is `confirmations` blocks deep, re-checking the receipt each time depth is reached so a
  // reorg that drops or reverts it throws (halting the builder before it persists the checkpoint) and a re-mine into a
  // different block restarts the depth count from there.
  private async awaitConfirmations(receipt: {
    blockNumber: bigint;
    transactionHash: Hex;
    status: 'success' | 'reverted';
  }): Promise<void> {
    if (this.options.confirmations === 0n) {
      return;
    }
    const client = this.options.l1TxUtils.client;
    const pollIntervalMs = this.options.confirmationPollIntervalMs ?? DEFAULT_CONFIRMATION_POLL_INTERVAL_MS;
    while (true) {
      if (this.stopped) {
        throw new Error('BatchPublisher stopped while awaiting confirmations');
      }
      const head = await client.getBlockNumber();
      if (head - receipt.blockNumber + 1n >= this.options.confirmations) {
        const fresh = await client.getTransactionReceipt({ hash: receipt.transactionHash }).catch(() => undefined);
        if (!fresh || fresh.status === 'reverted') {
          throw new Error(`Prover claim tx ${receipt.transactionHash} was reorged out or reverted before confirming`);
        }
        if (fresh.blockNumber === receipt.blockNumber) {
          return;
        }
        receipt = fresh;
      } else {
        await sleep(pollIntervalMs);
      }
    }
  }
}
