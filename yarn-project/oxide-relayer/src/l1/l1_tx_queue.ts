import { type Logger, createLogger } from '@aztec/foundation/log';
import { sleep } from '@aztec/foundation/sleep';

import { randomBytes } from 'node:crypto';
import {
  type Address,
  type Chain,
  type Hash,
  type LocalAccount,
  type PublicClient,
  TransactionNotFoundError,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
  type TransactionRequestEIP1559,
  type Transport,
  type WalletClient,
  createWalletClient,
  isAddressEqual,
  toHex,
  zeroHash,
} from 'viem';

import { l1Transport } from './client.js';
import { protectEndpoints } from './flashbots_protect.js';

const DEFAULT_POLL_INTERVAL_MS = 1_000;
const PROTECT_TX_STATUS_TIMEOUT_MS = 5_000;

/** A broadcast transaction and its settlement result. */
export interface SentL1Tx {
  txHash: Hash;
  nonce: number;
  /** Resolves with a mined receipt, including a revert; rejects on replacement or expiry. */
  settled: Promise<TransactionReceipt>;
}

/** Broadcasts within the current submission batch. */
export type SendL1Tx = (request: TransactionRequestEIP1559) => Promise<SentL1Tx>;

/** Rejects work that the queue did not run because it stopped. Workers treat it as a shutdown, not as a fault. */
export class L1TxQueueStoppedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'L1TxQueueStoppedError';
  }
}

/**
 * Shares one account across relayer flows. Each batch is a fixed snapshot of queued callbacks, with retries first.
 * Broadcasts use serial nonces, and each transaction settles independently. The next batch waits until Protect
 * drops the current batch or reports it terminal. On a public mempool, it waits until every nonce is consumed or the
 * node drops the batch.
 */
export class L1TxQueue {
  readonly address: Address;
  readonly blockWindow: number;
  /** Operator cap on `maxFeePerGas`, in wei. Each flow defers when the fee ceiling of its quote is above the cap. */
  readonly maxFeePerGasCap: bigint | undefined;
  private readonly disableSubmission: boolean;
  private readonly client: PublicClient;
  private readonly wallet: WalletClient<Transport, Chain, LocalAccount>;
  private readonly protectTxStatusUrl: string | undefined;
  private readonly pollIntervalMs: number;
  private readonly log: Logger;
  private readonly queue: {
    retry: boolean;
    submit(send: SendL1Tx): Promise<unknown>;
    resolve(value: unknown): void;
    reject(error: unknown): void;
  }[] = [];
  private readonly stoppedSignal: Promise<void>;
  private resolveStoppedSignal = () => {};
  private worker: Promise<void> | undefined;
  private resetBeforeNextBatch = false;
  private stopped = false;
  private broadcasts: Promise<void> = Promise.resolve();
  /** Lower bound when the read RPC has not seen the last broadcast. */
  private lastSentNonce: number | undefined;

  constructor(options: {
    client: PublicClient;
    wallet: WalletClient<Transport, Chain, LocalAccount>;
    blockWindow: number;
    protectTxStatusUrl?: string;
    /** Skip each send instead of signing and broadcasting it, and report it as mined. */
    disableSubmission?: boolean;
    maxFeePerGasCap?: bigint;
    pollIntervalMs?: number;
    logger?: Logger;
  }) {
    if (!Number.isInteger(options.blockWindow) || options.blockWindow < 1) {
      throw new Error(`invalid L1 block window '${options.blockWindow}'`);
    }
    this.client = options.client;
    this.wallet = options.wallet;
    this.address = options.wallet.account.address;
    this.blockWindow = options.blockWindow;
    this.protectTxStatusUrl = options.protectTxStatusUrl;
    this.disableSubmission = options.disableSubmission ?? false;
    this.maxFeePerGasCap = options.maxFeePerGasCap;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.log = options.logger ?? createLogger('oxide-relayer:l1-tx-queue');
    this.stoppedSignal = new Promise(resolve => {
      this.resolveStoppedSignal = resolve;
    });
  }

  enqueue<T>(submit: (send: SendL1Tx) => Promise<T>, { retry = false } = {}): Promise<T> {
    if (this.stopped) {
      return Promise.reject(new L1TxQueueStoppedError('L1 submission batcher is stopped'));
    }

    const result = new Promise<T>((resolve, reject) => {
      this.queue.push({
        retry,
        submit,
        resolve: value => resolve(value as T),
        reject,
      });
    });
    this.#startWorker();
    return result;
  }

  async stop(): Promise<void> {
    if (!this.stopped) {
      this.stopped = true;
      this.resolveStoppedSignal();
      this.#rejectQueued(new L1TxQueueStoppedError('L1 submission batcher stopped before queued work could run'));
    }
    await this.worker;
  }

  #startWorker(): void {
    if (this.worker) {
      return;
    }
    this.worker = this.#processQueue()
      .catch(error => {
        this.log.error('L1 submission batch worker failed', {
          event: 'l1_submission_batch_worker_failed',
          error: errMessage(error),
        });
        this.#rejectQueued(error);
      })
      .finally(() => {
        this.worker = undefined;
        if (!this.stopped && this.queue.length > 0) {
          this.#startWorker();
        }
      });
  }

  async #processQueue(): Promise<void> {
    while (!this.stopped && this.queue.length > 0) {
      // Collect callbacks enqueued in the same turn before closing this batch's fixed snapshot.
      await Promise.resolve();
      const snapshot = this.queue.splice(0);
      snapshot.sort((left, right) => Number(right.retry) - Number(left.retry));
      if (this.resetBeforeNextBatch) {
        this.lastSentNonce = undefined;
        this.resetBeforeNextBatch = false;
      }

      const sent: SentL1Tx[] = [];
      for (const submission of snapshot) {
        if (this.stopped) {
          submission.reject(new L1TxQueueStoppedError('L1 submission batcher stopped before queued work could run'));
          continue;
        }
        try {
          submission.resolve(
            await submission.submit(async request => {
              const transaction = await this.#send(request);
              sent.push(transaction);
              return transaction;
            }),
          );
        } catch (error) {
          submission.reject(error);
        }
      }

      if (sent.length > 0 && !this.stopped && !this.disableSubmission) {
        await this.#waitForBatchWindow(sent);
      }
    }
  }

  /**
   * Holds the next snapshot while a tx in `sent` can still land. Through Protect a tx is dead once the relay reports
   * it terminal or the drop window has passed, and its nonce is free again, so the cached nonce is reset before the
   * next batch. Through a public mempool a local expiry does not kill a tx, so `#waitForNoncesConsumed` holds instead.
   */
  async #waitForBatchWindow(sent: SentL1Tx[]): Promise<void> {
    if (!this.protectTxStatusUrl) {
      await this.#waitForNoncesConsumed(sent);
      return;
    }
    this.resetBeforeNextBatch = true;
    const expiresAfterBlock = (await this.client.getBlockNumber()) + 1n + BigInt(this.blockWindow);
    let reportedStatusError = false;
    let reportedBlockError = false;
    while (!this.stopped) {
      try {
        const terminal = await Promise.all(
          sent.map(transaction => this.#isProtectTransactionTerminal(transaction.txHash)),
        );
        if (terminal.every(Boolean)) {
          return;
        }
      } catch (error) {
        if (!reportedStatusError) {
          reportedStatusError = true;
          this.log.warn('Failed to read Protect transaction status; waiting for the block window', {
            event: 'l1_submission_batch_status_failed',
            error: errMessage(error),
          });
        }
      }
      try {
        if ((await this.client.getBlockNumber()) > expiresAfterBlock) {
          return;
        }
      } catch (error) {
        if (!reportedBlockError) {
          reportedBlockError = true;
          this.log.warn('Failed to read the L1 block number while waiting for the submission window', {
            event: 'l1_submission_batch_block_read_failed',
            error: errMessage(error),
          });
        }
      }
      await Promise.race([sleep(this.pollIntervalMs), this.stoppedSignal]);
    }
  }

  /**
   * Holds until the chain uses the last nonce of `sent`, or until the node drops the batch. A node drops a tx that the
   * base fee prices out (anvil does), and a full pool evicts one. An expired tx can still land, and so can every later
   * tx that waits on its nonce. So a drop counts only after every monitor has ended, and only when the node knows none
   * of the txs that have no receipt and an unused nonce. The next batch then starts at the node's pending count.
   */
  async #waitForNoncesConsumed(sent: SentL1Tx[]): Promise<void> {
    const address = this.address;
    const lastNonce = Math.max(...sent.map(transaction => transaction.nonce));
    // Set when every monitor has ended. A read RPC can lag behind a broadcast, so the queue looks for a drop only
    // after the expiry.
    let unmined: SentL1Tx[] | undefined;
    void Promise.allSettled(sent.map(transaction => transaction.settled)).then(results => {
      unmined = sent.filter((_, index) => results[index].status === 'rejected');
    });
    let reportedNonceError = false;
    while (!this.stopped) {
      try {
        const minedCount = await this.client.getTransactionCount({ address, blockTag: 'latest' });
        if (minedCount > lastNonce) {
          return;
        }
        if (unmined) {
          const unused = unmined.filter(transaction => transaction.nonce >= minedCount);
          if (unused.length > 0 && !(await this.#nodeKnowsAny(unused))) {
            this.log.warn('The L1 node dropped the submission batch; the next batch reuses its nonces', {
              event: 'l1_submission_batch_dropped',
              droppedNonces: unused.map(transaction => transaction.nonce),
              lastNonce,
            });
            this.resetBeforeNextBatch = true;
            return;
          }
        }
      } catch (error) {
        if (!reportedNonceError) {
          reportedNonceError = true;
          this.log.warn('Failed to read the L1 nonce or a batch tx while waiting for the batch to land', {
            event: 'l1_submission_batch_nonce_read_failed',
            error: errMessage(error),
          });
        }
      }
      await Promise.race([sleep(this.pollIntervalMs), this.stoppedSignal]);
    }
  }

  /** True when the node holds one of `transactions` in its pool or serves it from a block. */
  async #nodeKnowsAny(transactions: SentL1Tx[]): Promise<boolean> {
    const known = await Promise.all(
      transactions.map(async ({ txHash }) => {
        try {
          await this.client.getTransaction({ hash: txHash });
          return true;
        } catch (err) {
          if (err instanceof TransactionNotFoundError) {
            return false;
          }
          throw err;
        }
      }),
    );
    return known.includes(true);
  }

  #rejectQueued(error: Error): void {
    for (const submission of this.queue.splice(0)) {
      submission.reject(error);
    }
  }

  /** Broadcasts `request` after all earlier broadcasts, then starts its monitor. */
  async #send(request: TransactionRequestEIP1559): Promise<SentL1Tx> {
    if (this.disableSubmission) {
      return this.#skipSend(request);
    }
    const { txHash, nonce, sentAtBlock } = await this.#inOrder(() => this.#broadcast(request));
    const settled = this.#monitor(txHash, nonce, sentAtBlock);
    // Callers see a failure through `settled`. This catch only prevents an unhandled rejection.
    void settled.catch(() => {});
    return { txHash, nonce, settled };
  }

  /**
   * The send when submission is disabled. The callers already simulated the tx, so we just skip. We return a fake
   * receipt of a successful tx. We cannot know the gas that the tx uses or its gas price, so the receipt uses the gas
   * limit and `maxFeePerGas`: the most that the tx can cost.
   */
  #skipSend(request: TransactionRequestEIP1559): SentL1Tx {
    const txHash = toHex(randomBytes(32));
    const gas = request.gas ?? 0n;
    const receipt: TransactionReceipt = {
      status: 'success',
      type: 'eip1559',
      transactionHash: txHash,
      transactionIndex: 0,
      blockHash: zeroHash,
      blockNumber: 0n,
      from: this.address,
      to: request.to ?? null,
      contractAddress: null,
      gasUsed: gas,
      cumulativeGasUsed: gas,
      effectiveGasPrice: request.maxFeePerGas ?? 0n,
      logs: [],
      logsBloom: `0x${'00'.repeat(256)}`,
    };
    return { txHash, nonce: 0, settled: Promise.resolve(receipt) };
  }

  /** Runs `broadcast` after the earlier broadcasts settle. A failed broadcast does not stop the next one. */
  #inOrder<T>(broadcast: () => Promise<T>): Promise<T> {
    const result = this.broadcasts.then(broadcast);
    this.broadcasts = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async #broadcast(request: TransactionRequestEIP1559) {
    const [pendingNonce, sentAtBlock] = await Promise.all([
      this.client.getTransactionCount({ address: this.address, blockTag: 'pending' }),
      this.client.getBlockNumber({ cacheTime: 0 }),
    ]);
    const nonce =
      this.lastSentNonce !== undefined && pendingNonce <= this.lastSentNonce ? this.lastSentNonce + 1 : pendingNonce;
    const txHash = await this.wallet.sendTransaction({
      ...request,
      nonce,
      type: 'eip1559',
    });
    this.lastSentNonce = nonce;
    this.log.debug('Sent L1 transaction', {
      event: 'l1_tx_sent',
      txHash,
      nonce,
      sentAtBlock: sentAtBlock.toString(),
      to: request.to,
      gasLimit: request.gas?.toString(),
      maxFeePerGas: request.maxFeePerGas?.toString(),
      maxPriorityFeePerGas: request.maxPriorityFeePerGas?.toString(),
    });
    return { txHash, nonce, sentAtBlock };
  }

  /**
   * Reads the chain until it uses the nonce of the transaction or passes the expiry bound. Protect drops a
   * transaction after block `sentAtBlock + 1 + blockWindow`, and the last `+ 1` covers a relay that reads one block
   * ahead of this sender at broadcast.
   */
  async #monitor(txHash: Hash, nonce: number, sentAtBlock: bigint): Promise<TransactionReceipt> {
    const lastBlock = sentAtBlock + BigInt(this.blockWindow + 2);
    let reportedReadError = false;
    for (;;) {
      let terminalError: string | undefined;
      try {
        const blockNumber = await this.client.getBlockNumber({ cacheTime: 0 });
        const minedNonce = await this.client.getTransactionCount({ address: this.address, blockTag: 'latest' });
        if (minedNonce > nonce) {
          const receipt = await this.#readReceipt(txHash);
          if (receipt) {
            return receipt;
          }
          // A node can count the nonce before it serves the receipt. Only a different transaction with the nonce in
          // a block shows a replacement.
          const nonceUser = await this.#findNonceUser(nonce, sentAtBlock);
          if (nonceUser !== undefined && nonceUser !== txHash) {
            terminalError = `L1 transaction ${txHash} has no receipt, and a different transaction used its nonce ${nonce}`;
          }
        } else if (blockNumber > lastBlock) {
          terminalError = `L1 transaction ${txHash} with nonce ${nonce} is not in a block up to block ${lastBlock}`;
        }
      } catch (err) {
        if (!reportedReadError) {
          reportedReadError = true;
          this.log.warn('Failed to read the state of an L1 transaction; retrying', {
            event: 'l1_tx_monitor_read_failed',
            txHash,
            nonce,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (terminalError) {
        throw new Error(terminalError);
      }
      await sleep(this.pollIntervalMs);
    }
  }

  /**
   * Returns the hash of the transaction of this account with `nonce` in a block from `fromBlock` to the head. Returns
   * `undefined` when the node does not serve that block yet.
   */
  async #findNonceUser(nonce: number, fromBlock: bigint): Promise<Hash | undefined> {
    const head = await this.client.getBlockNumber({ cacheTime: 0 });
    for (let blockNumber = fromBlock; blockNumber <= head; blockNumber++) {
      const block = await this.client.getBlock({ blockNumber, includeTransactions: true });
      const tx = block.transactions.find(tx => tx.nonce === nonce && isAddressEqual(tx.from, this.address));
      if (tx) {
        return tx.hash;
      }
    }
    return undefined;
  }

  async #readReceipt(txHash: Hash): Promise<TransactionReceipt | undefined> {
    try {
      return await this.client.getTransactionReceipt({ hash: txHash });
    } catch (err) {
      if (err instanceof TransactionReceiptNotFoundError) {
        return undefined;
      }
      throw err;
    }
  }

  async #isProtectTransactionTerminal(txHash: Hash): Promise<boolean> {
    const response = await fetch(`${this.protectTxStatusUrl}${txHash}`, {
      signal: AbortSignal.timeout(PROTECT_TX_STATUS_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Protect tx-status request failed with HTTP ${response.status}`);
    }
    const status = (await response.json()) as { status: string; simError?: string; isRevert?: boolean };
    return (
      status.status === 'INCLUDED' ||
      status.status === 'FAILED' ||
      status.status === 'CANCELLED' ||
      status.isRevert === true ||
      status.simError === 'ExecutionReverted'
    );
  }
}

function errMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** True when `maxFeePerGas` is above the operator cap `maxFeePerGasCap`. Always false when no cap is set. */
export function isAboveMaxFeePerGas(
  { maxFeePerGasCap }: { readonly maxFeePerGasCap?: bigint },
  maxFeePerGas: bigint,
): boolean {
  return maxFeePerGasCap !== undefined && maxFeePerGas > maxFeePerGasCap;
}

/**
 * Creates the L1 tx queue for `account` on the route of `client`'s chain. On a chain with a Protect endpoint,
 * the wallet sends transactions to Protect and does all other requests on `readL1RpcUrl`.
 */
export function createL1TxQueue(options: {
  client: PublicClient<Transport, Chain>;
  account: LocalAccount;
  readL1RpcUrl: string;
  flashbotsBlockRange: number;
  disableSubmission?: boolean;
  maxFeePerGasCap?: bigint;
}): L1TxQueue {
  const { client, account, readL1RpcUrl, flashbotsBlockRange, disableSubmission, maxFeePerGasCap } = options;
  const endpoints = protectEndpoints(client.chain.id, flashbotsBlockRange);
  const wallet = createWalletClient({
    account,
    chain: client.chain,
    transport: l1Transport(readL1RpcUrl, endpoints?.rpcUrl),
  });
  return new L1TxQueue({
    client,
    wallet,
    blockWindow: flashbotsBlockRange,
    protectTxStatusUrl: endpoints?.txStatusUrl,
    disableSubmission,
    maxFeePerGasCap,
  });
}
