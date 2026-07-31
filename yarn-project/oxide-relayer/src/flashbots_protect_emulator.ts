import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { type Hex, type TransactionSerialized, keccak256, parseTransaction, recoverTransactionAddress } from 'viem';

/**
 * JSON-RPC proxy in front of an anvil node emulating documented Flashbots Protect RPC behavior
 * (https://docs.flashbots.net/flashbots-protect/settings-guide, /cancellations, /quick-start):
 *
 * - `eth_sendRawTransaction` holds the tx privately: it is invisible to every read (pending nonce,
 *   mempool) until a builder includes it on-chain.
 * - A held tx is retried for `blockRange` blocks (default 25) and silently dropped afterwards; the
 *   nonce is never consumed and nothing lands on-chain.
 * - A tx with the same nonce as a held tx, `from == to`, zero value, and empty data is a
 *   cancellation request: the held tx is discarded, the cancellation itself never lands on-chain,
 *   and it costs nothing.
 * - A same-nonce non-cancellation tx replaces the held tx.
 * - Txs with a zero priority fee are rejected with an error at submission.
 * - Every other request is proxied to the backing node, so reads behave exactly like a public node.
 *
 * Inclusion is test-controlled: when `includePrivateTxs` is true, held txs are forwarded to anvil
 * (in executable nonce order) as part of `mineBlock`; when false they stay private until dropped.
 * Blocks only advance via `mineBlock` (the backing anvil must run with --no-mining), each +12s of
 * L1 time so `L1TxUtils`' L1-timestamp-based timeouts elapse quickly in wall-clock terms.
 */
export class FlashbotsProtectEmulator {
  private server?: Server;
  private held = new Map<string, HeldTx>(); // keyed by `${from}:${nonce}`

  /** When false, held txs are never forwarded for inclusion (a tx that never wins the auction). */
  includePrivateTxs = true;

  readonly includedTxs: Hex[] = [];
  readonly droppedTxs: Hex[] = [];
  /** Cancellation requests honored: hash of the cancelled tx and of the cancellation that authenticated it. */
  readonly cancellations: { cancelledTxHash: Hex; cancelTxHash: Hex }[] = [];
  readonly zeroPriorityRejections: Hex[] = [];

  constructor(
    private readonly anvilUrl: string,
    private readonly blockRange = 25,
  ) {}

  get url(): string {
    const address = this.server?.address();
    if (!address || typeof address === 'string') {
      throw new Error('emulator not started');
    }
    return `http://127.0.0.1:${address.port}`;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      let body = '';
      req.on('data', chunk => (body += chunk));
      req.on('end', () => {
        void this.handle(body)
          .then(response => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(response));
          })
          .catch(err => {
            res.writeHead(500);
            res.end(String(err));
          });
      });
    });
    await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve));
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve, reject) => this.server?.close(err => (err ? reject(err) : resolve())));
  }

  pendingPrivateTxCount(): number {
    return this.held.size;
  }

  /**
   * Advance one L1 block (+12s): drop held txs past their retry window, forward includable held txs
   * to anvil in executable nonce order, then mine.
   */
  async mineBlock(): Promise<void> {
    const blockNumber = BigInt((await this.anvil('eth_blockNumber', [])) as string);

    for (const [key, tx] of this.held) {
      if (blockNumber - tx.receivedAtBlock >= BigInt(this.blockRange)) {
        this.held.delete(key);
        this.droppedTxs.push(tx.hash);
      }
    }

    if (this.includePrivateTxs) {
      // Forward only txs executable at the sender's confirmed nonce; a tx stacked behind a private
      // (or dropped) nonce must stay invisible rather than sit in anvil's public pool.
      for (const from of new Set([...this.held.values()].map(tx => tx.from))) {
        let nonce = Number(await this.anvil('eth_getTransactionCount', [from, 'latest']));
        for (let tx = this.held.get(`${from}:${nonce}`); tx; tx = this.held.get(`${from}:${++nonce}`)) {
          await this.anvil('eth_sendRawTransaction', [tx.raw]);
          this.held.delete(`${from}:${nonce}`);
          this.includedTxs.push(tx.hash);
        }
      }
    }

    const { timestamp } = (await this.anvil('eth_getBlockByNumber', ['latest', false])) as { timestamp: string };
    await this.anvil('evm_setNextBlockTimestamp', [`0x${(BigInt(timestamp) + 12n).toString(16)}`]);
    await this.anvil('evm_mine', []);
  }

  private async handle(body: string): Promise<unknown> {
    const request = JSON.parse(body) as { id: number; jsonrpc: string; method: string; params?: unknown[] };
    if (request.method === 'eth_sendRawTransaction') {
      return await this.onSendRawTransaction(request);
    }
    const response = await fetch(this.anvilUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    return await response.json();
  }

  private async onSendRawTransaction(request: { id: number; jsonrpc: string; params?: unknown[] }): Promise<unknown> {
    const raw = (request.params as [TransactionSerialized])[0];
    const hash = keccak256(raw);
    const tx = parseTransaction(raw);
    const from = (await recoverTransactionAddress({ serializedTransaction: raw })).toLowerCase();
    const nonce = tx.nonce!;
    const key = `${from}:${nonce}`;

    const reply = (result?: Hex, error?: { code: number; message: string }) => ({
      id: request.id,
      jsonrpc: request.jsonrpc,
      ...(error ? { error } : { result }),
    });

    if ((tx.maxPriorityFeePerGas ?? 0n) === 0n) {
      this.zeroPriorityRejections.push(hash);
      return reply(undefined, { code: -32602, message: 'transaction underpriced: priority fee below minimum' });
    }

    const heldAtNonce = this.held.get(key);
    const isCancellationShape = tx.to?.toLowerCase() === from && (tx.value ?? 0n) === 0n && (tx.data ?? '0x') === '0x';
    if (heldAtNonce && isCancellationShape) {
      this.held.delete(key);
      this.cancellations.push({ cancelledTxHash: heldAtNonce.hash, cancelTxHash: hash });
      return reply(hash);
    }

    const blockNumber = BigInt((await this.anvil('eth_blockNumber', [])) as string);
    this.held.set(key, { raw, hash, from, receivedAtBlock: blockNumber });
    return reply(hash);
  }

  private async anvil(method: string, params: unknown[]): Promise<unknown> {
    const response = await fetch(this.anvilUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
    });
    const { result, error } = (await response.json()) as { result?: unknown; error?: { message: string } };
    if (error) {
      throw new Error(`anvil ${method} failed: ${error.message}`);
    }
    return result;
  }
}

interface HeldTx {
  raw: Hex;
  hash: Hex;
  from: string;
  receivedAtBlock: bigint;
}
