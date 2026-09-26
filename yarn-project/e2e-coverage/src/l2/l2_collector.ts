import { FunctionSelector } from '@aztec/stdlib/abi';
import type { AztecAddress } from '@aztec/stdlib/aztec-address';
import type { AztecNode } from '@aztec/stdlib/interfaces/client';
import { type Tx, TxExecutionResult, type TxHash } from '@aztec/stdlib/tx';

import type { L2Index, L2Meta } from './l2_format.js';

/** An enqueued public call of a sent transaction. */
interface PublicCall {
  address: AztecAddress;
  selector: string;
}

/** The node methods that {@link L2Collector.flush} reads. */
export type L2Node = Pick<AztecNode, 'getTxReceipt' | 'getContract'>;

/**
 * Records the Noir entrypoints that one test file reaches. A private or utility function counts when a PXE runs its
 * circuit. A public function counts when a transaction enqueues a call to it, and the transaction is mined and its
 * execution succeeds. Nested public calls are not seen.
 *
 * Each transaction is resolved on the node that accepted it, so a suite with two nodes flushes each one. The data is
 * complete when no accepted transaction is left unresolved.
 */
export class L2Collector {
  readonly meta: L2Meta = {
    complete: false,
    txsSent: 0,
    txsCounted: 0,
    txsNotCounted: 0,
    unknownCalls: 0,
    errors: [],
  };
  private readonly reached = new Set<string>();
  private sent: { node: object; hash: TxHash; calls: PublicCall[] }[] = [];

  /** Records a private or utility function that a PXE ran. */
  recordCircuit(contractName: string, functionName: string): void {
    this.reached.add(`noir:${contractName}.${functionName}`);
  }

  /** Records a transaction that `node` accepted. */
  recordTx(tx: Pick<Tx, 'getTxHash' | 'getPublicCallRequestsWithCalldata'>, node: object): void {
    this.meta.txsSent++;
    this.meta.complete = false;
    const calls = tx.getPublicCallRequestsWithCalldata().map(call => ({
      address: call.request.contractAddress,
      selector: call.calldata.length > 0 ? FunctionSelector.fromField(call.calldata[0]).toString() : '',
    }));
    this.sent.push({ node, hash: tx.getTxHash(), calls });
  }

  /**
   * Resolves the public calls of the transactions that `node` accepted. Call it while the node still runs. It never
   * throws: a failed lookup goes into the meta, and the data is then not valid.
   */
  async flush(node: L2Node, index: L2Index): Promise<void> {
    try {
      const byClass = new Map(index.contracts.map(c => [c.classId, c]));
      const mine = this.sent.filter(tx => tx.node === node);
      this.sent = this.sent.filter(tx => tx.node !== node);
      for (const { hash, calls } of mine) {
        const receipt = await node.getTxReceipt(hash);
        if (!('executionResult' in receipt) || receipt.executionResult !== TxExecutionResult.SUCCESS) {
          this.meta.txsNotCounted++;
          continue;
        }
        this.meta.txsCounted++;
        for (const call of calls) {
          const instance = await node.getContract(call.address, receipt.blockNumber);
          const contract = instance && byClass.get(instance.currentContractClassId.toString());
          const name = contract?.publicSelectors[call.selector];
          if (contract && name) {
            this.reached.add(`noir:${contract.name}.${name}`);
          } else {
            this.meta.unknownCalls++;
          }
        }
      }
      this.meta.complete = this.sent.length === 0;
    } catch (err) {
      this.meta.errors.push(`flush: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The entrypoints reached so far, as unit ids. */
  units(): string[] {
    return [...this.reached].sort();
  }
}
