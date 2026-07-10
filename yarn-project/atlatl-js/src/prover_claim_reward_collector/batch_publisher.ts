import { L1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { Logger, createLogger } from '@aztec/foundation/log';
import { SerialQueue } from '@aztec/foundation/queue';

import { PoolAbi } from '@oxide/l1-contracts';
import { PoolContract, ProverClaim, RewardFloors, toProverClaimArgs } from '@oxide/l1-contracts/pool.js';

import { type Hex, encodeFunctionData } from 'viem';

import { ProverPortalConfig } from '../prover_claim_lib/index.js';

/** Submits prover-claim batches. The `l1TxUtils` signer must be the prover: the Pool pays rewards
 *  to the transaction sender and checks its proof-submission eligibility. */
export interface BatchPublisherOptions {
  pool: PoolContract;
  l1TxUtils: L1TxUtils;
  log?: Logger;
}

export class BatchPublisher {
  private readonly queue = new SerialQueue();
  private readonly log: Logger;

  constructor(private readonly options: BatchPublisherOptions) {
    this.log = options.log ?? createLogger('atlatl:batch-publisher');
  }

  start(): void {
    this.queue.start();
  }

  async stop(): Promise<void> {
    await this.queue.cancel();
  }

  async publish(portal: ProverPortalConfig, claims: ProverClaim[], floors: RewardFloors): Promise<void> {
    await this.queue.put(() => this.submit(portal, claims, floors));
  }

  private async submit(portal: ProverPortalConfig, claims: ProverClaim[], floors: RewardFloors): Promise<void> {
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
    await this.options.l1TxUtils.sendAndMonitorTransaction({ to: this.options.pool.address.toString(), data });
  }
}
