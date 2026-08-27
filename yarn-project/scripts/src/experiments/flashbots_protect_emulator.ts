// /**
//  * A focused local stand-in for Flashbots Protect's fast-mode endpoint, backed by an Anvil node. It exists to test
//  * the nonce-gap experiment harness (and the relayer's own assumptions) against the specific Protect behaviours
//  * they depend on, without spending real ETH or waiting on a live relay.
//  *
//  * Modelled surface: `eth_sendRawTransaction` on the fast-mode path (private, non-mempool submission), a
//  * `blockRange`-derived inclusion deadline, `canRevert` per submission, an authenticated
//  * `eth_getTransactionCount(address, "pending")` that reveals the sender's private nonce chain only to a caller who
//  * signs the request with that same address, `eth_cancelPrivateTransaction` as a direct test control, the
//  * self-transaction cancellation shape (a signed empty transfer to oneself), and a `GET /tx/<hash>` status endpoint
//  * shaped like Protect's documented one (`PENDING` / `INCLUDED` / `FAILED` / `CANCELLED` / `UNKNOWN`, plus
//  * `maxBlockNumber` and, on failure, a `simError`).
//  *
//  * Not modelled: searchers, TEE hints, builder multiplexing, auction latency, exact upstream error text or codes,
//  * and real relay replacement/cancellation propagation. Same-nonce replacement has no documented rule upstream, so
//  * this emulator keeps every distinct same-nonce submission as a separate live candidate and lets a test choose
//  * which one is attempted (`setPreferredCandidate`); it defaults to the earliest submitted. Cancellation mirrors
//  * the current open-source relay: it targets only the most recently submitted hash for a sender-and-nonce pair.
//  *
//  * Block building: `mineBlock()` first probes the queue on a throwaway Anvil snapshot, sending and mining one
//  * candidate at a time so a job-race revert only ever affects that one candidate (its nonce is never actually
//  * spent) and stops that sender's chain at the first nonce with no viable candidate. It then reverts to the
//  * pre-probe snapshot and resubmits every surviving candidate together, mined once, so a sender's several
//  * consecutive nonces land in the same block and a raced loser is never mined as a revert.
//  */
// import type { AddressInfo } from 'node:net';
// import * as http from 'node:http';

// import {
//   type Address,
//   type Hex,
//   type LocalAccount,
//   type TransactionSerialized,
//   createTestClient,
//   http as httpTransport,
//   keccak256,
//   numberToHex,
//   parseTransaction,
//   publicActions,
//   recoverMessageAddress,
//   recoverTransactionAddress,
// } from 'viem';
// import { foundry } from 'viem/chains';

// export type ProtectTxStatus = 'PENDING' | 'INCLUDED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN';

// export interface ProtectStatusResponse {
//   status: ProtectTxStatus;
//   hash: Hex;
//   maxBlockNumber: number;
//   transaction: {
//     from: Address;
//     to: Address | null;
//     nonce: number;
//     value: Hex;
//     gas: Hex;
//     maxFeePerGas: Hex;
//     maxPriorityFeePerGas: Hex;
//     input: Hex;
//     hash: Hex;
//   } | null;
//   fastMode: true;
//   seenInMempool: boolean;
//   simError?: string;
// }

// interface PrivateTx {
//   hash: Hex;
//   raw: Hex;
//   sender: Address;
//   nonce: number;
//   to: Address | null;
//   value: bigint;
//   data: Hex;
//   gas: bigint;
//   maxFeePerGas: bigint;
//   maxPriorityFeePerGas: bigint;
//   canRevert: boolean;
//   sequence: number;
//   maxBlockNumber: number;
//   status: ProtectTxStatus;
//   blockNumber?: number;
//   simError?: string;
// }

// export interface FlashbotsProtectEmulatorOptions {
//   /** The Anvil JSON-RPC URL this emulator drives. Run it with `--no-mining` so `mineBlock` fully controls blocks. */
//   anvilUrl: string;
//   /** Default drop window in blocks, mirroring Protect's `?blockRange=N`. A submission may override it. */
//   blockRange?: number;
// }

// /** Signs a Protect authentication header for `body`, the exact bytes of the JSON-RPC request about to be sent. */
// export async function signProtectAuthHeader(account: LocalAccount, body: string): Promise<string> {
//   const bodyHash = keccak256(new TextEncoder().encode(body));
//   const signature = await account.signMessage({ message: { raw: bodyHash } });
//   return `${account.address}:${signature}`;
// }

// export class FlashbotsProtectEmulator {
//   private readonly chain: ReturnType<typeof createTestClient> & ReturnType<typeof publicActions>;
//   private readonly defaultBlockRange: number;
//   private server: http.Server | undefined;
//   private serverUrl = '';

//   private readonly txs = new Map<Hex, PrivateTx>();
//   /** `${sender.toLowerCase()}:${nonce}` -> every hash ever submitted for that slot, oldest first. */
//   private readonly bucket = new Map<string, Hex[]>();
//   private readonly senderByKey = new Map<string, Address>();
//   /** The highest nonce ever accepted for a sender, so contiguity checks survive cancellations and inclusions. */
//   private readonly highestAcceptedNonce = new Map<string, number>();
//   private readonly preferredCandidate = new Map<string, Hex>();
//   private sequence = 0;

//   constructor(options: FlashbotsProtectEmulatorOptions) {
//     this.defaultBlockRange = options.blockRange ?? 5;
//     this.chain = createTestClient({ chain: foundry, mode: 'anvil', transport: httpTransport(options.anvilUrl) }).extend(
//       publicActions,
//     ) as unknown as ReturnType<typeof createTestClient> & ReturnType<typeof publicActions>;
//   }

//   /** Starts the HTTP-facing JSON-RPC + status server on an ephemeral port and returns its base URL. */
//   async start(): Promise<{ url: string }> {
//     this.server = http.createServer((req, res) => void this.handleRequest(req, res));
//     await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve));
//     this.serverUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
//     return { url: this.serverUrl };
//   }

//   async stop(): Promise<void> {
//     const server = this.server;
//     if (!server) {
//       return;
//     }
//     await new Promise<void>(resolve => server.close(() => resolve()));
//   }

//   /** Reads the documented Protect status shape for `hash`, or `UNKNOWN` if the emulator never saw it. */
//   getStatus(hash: Hex): ProtectStatusResponse {
//     const tx = this.txs.get(hash);
//     if (!tx) {
//       return { status: 'UNKNOWN', hash, maxBlockNumber: 0, transaction: null, fastMode: true, seenInMempool: false };
//     }
//     return {
//       status: tx.status,
//       hash,
//       maxBlockNumber: tx.maxBlockNumber,
//       transaction: {
//         from: tx.sender,
//         to: tx.to,
//         nonce: tx.nonce,
//         value: numberToHex(tx.value),
//         gas: numberToHex(tx.gas),
//         maxFeePerGas: numberToHex(tx.maxFeePerGas),
//         maxPriorityFeePerGas: numberToHex(tx.maxPriorityFeePerGas),
//         input: tx.data,
//         hash,
//       },
//       fastMode: true,
//       seenInMempool: tx.status !== 'CANCELLED',
//       ...(tx.simError ? { simError: tx.simError } : {}),
//     };
//   }

//   /** Direct cancellation, mirroring `eth_cancelPrivateTransaction` as a test control (no relay auth modelled). */
//   cancel(hash: Hex): boolean {
//     const tx = this.txs.get(hash);
//     if (!tx || tx.status !== 'PENDING') {
//       return false;
//     }
//     tx.status = 'CANCELLED';
//     return true;
//   }

//   /** Overrides which live candidate `mineBlock` attempts for a contested sender-and-nonce slot. */
//   setPreferredCandidate(sender: Address, nonce: number, hash: Hex): void {
//     this.preferredCandidate.set(`${sender.toLowerCase()}:${nonce}`, hash);
//   }

//   /**
//    * Assembles and mines one Anvil block from the private queue. See the module doc for the probe-then-commit
//    * algorithm; the result lists exactly the hashes actually included, in their mined order.
//    */
//   async mineBlock(): Promise<{ blockNumber: bigint; included: Hex[] }> {
//     const targetBlockNumber = (await this.chain.getBlockNumber()) + 1n;
//     const preProbeSnapshot = await this.chain.snapshot();
//     const selected: Hex[] = [];

//     for (const senderKey of this.sendersWithLiveCandidatesBySequence()) {
//       const sender = this.senderByKey.get(senderKey)!;
//       let nextNonce = await this.chain.getTransactionCount({ address: sender, blockTag: 'latest' });
//       for (;;) {
//         const candidateHash = this.pickCandidate(senderKey, nextNonce);
//         if (!candidateHash) {
//           break;
//         }
//         const candidate = this.txs.get(candidateHash)!;
//         if (targetBlockNumber > BigInt(candidate.maxBlockNumber)) {
//           candidate.status = 'FAILED';
//           candidate.simError = 'expired before inclusion: past maxBlockNumber';
//           break;
//         }

//         const attemptSnapshot = await this.chain.snapshot();
//         await this.chain.sendRawTransaction({ serializedTransaction: candidate.raw });
//         await this.chain.mine({ blocks: 1 });
//         const receipt = await this.chain.getTransactionReceipt({ hash: candidateHash });
//         if (receipt.status === 'success' || candidate.canRevert) {
//           selected.push(candidateHash);
//           nextNonce += 1;
//           continue;
//         }
//         await this.chain.revert({ id: attemptSnapshot });
//         candidate.simError = 'reverted during simulation';
//         break;
//       }
//     }

//     await this.chain.revert({ id: preProbeSnapshot });

//     for (const hash of selected) {
//       await this.chain.sendRawTransaction({ serializedTransaction: this.txs.get(hash)!.raw });
//     }
//     if (selected.length > 0) {
//       await this.chain.mine({ blocks: 1 });
//     }
//     const blockNumber = await this.chain.getBlockNumber();
//     for (const hash of selected) {
//       const tx = this.txs.get(hash)!;
//       tx.status = 'INCLUDED';
//       tx.blockNumber = Number(blockNumber);
//       this.supersedeSiblings(tx.sender, tx.nonce, hash);
//     }
//     return { blockNumber, included: selected };
//   }

//   private sendersWithLiveCandidatesBySequence(): string[] {
//     const earliestLiveSequence = new Map<string, number>();
//     for (const tx of this.txs.values()) {
//       if (tx.status !== 'PENDING') {
//         continue;
//       }
//       const key = tx.sender.toLowerCase();
//       const seq = earliestLiveSequence.get(key);
//       if (seq === undefined || tx.sequence < seq) {
//         earliestLiveSequence.set(key, tx.sequence);
//       }
//     }
//     return [...earliestLiveSequence.entries()].sort((a, b) => a[1] - b[1]).map(([key]) => key);
//   }

//   private liveCandidatesFor(senderKey: string, nonce: number): Hex[] {
//     return (this.bucket.get(`${senderKey}:${nonce}`) ?? []).filter(hash => this.txs.get(hash)?.status === 'PENDING');
//   }

//   private pickCandidate(senderKey: string, nonce: number): Hex | undefined {
//     const preferred = this.preferredCandidate.get(`${senderKey}:${nonce}`);
//     const live = this.liveCandidatesFor(senderKey, nonce);
//     if (preferred && live.includes(preferred)) {
//       return preferred;
//     }
//     return live[0];
//   }

//   private cancelLatestForNonce(sender: Address, nonce: number): Hex | undefined {
//     const latest = this.liveCandidatesFor(sender.toLowerCase(), nonce).at(-1);
//     if (latest) {
//       this.cancel(latest);
//     }
//     return latest;
//   }

//   private supersedeSiblings(sender: Address, nonce: number, winner: Hex): void {
//     for (const hash of this.bucket.get(`${sender.toLowerCase()}:${nonce}`) ?? []) {
//       if (hash === winner) {
//         continue;
//       }
//       const tx = this.txs.get(hash);
//       if (tx?.status === 'PENDING') {
//         tx.status = 'FAILED';
//         tx.simError = `superseded by ${winner}`;
//       }
//     }
//   }

//   private async submitRawTransaction(raw: Hex, options: { canRevert: boolean; blockRange: number }): Promise<Hex> {
//     const parsed = parseTransaction(raw);
//     if (parsed.type !== 'eip1559') {
//       throw new Error(`unsupported transaction type '${parsed.type}': the emulator only models EIP-1559 submissions`);
//     }
//     const hash = keccak256(raw);
//     const sender = await recoverTransactionAddress({ serializedTransaction: raw as TransactionSerialized });
//     const senderKey = sender.toLowerCase();
//     const nonce = parsed.nonce ?? 0;
//     const to = parsed.to ?? null;
//     const value = parsed.value ?? 0n;
//     const data = parsed.data ?? '0x';

//     const isSelfCancelShape = to !== null && to.toLowerCase() === senderKey && value === 0n && data === '0x';
//     if (isSelfCancelShape) {
//       this.cancelLatestForNonce(sender, nonce);
//       return hash;
//     }

//     if ((parsed.maxPriorityFeePerGas ?? 0n) <= 0n) {
//       throw new Error('Flashbots Protect requires a non-zero priority fee');
//     }

//     const onChainNonce = await this.chain.getTransactionCount({ address: sender, blockTag: 'latest' });
//     const privateMax = this.highestAcceptedNonce.get(senderKey);
//     const chainTop = Math.max(onChainNonce - 1, privateMax ?? -1);
//     if (nonce < onChainNonce) {
//       throw new Error(`nonce ${nonce} is below the confirmed nonce ${onChainNonce}`);
//     }
//     if (nonce > chainTop + 1) {
//       throw new Error(`nonce ${nonce} is not contiguous: the next eligible nonce is ${chainTop + 1}`);
//     }

//     const currentBlock = await this.chain.getBlockNumber();
//     const tx: PrivateTx = {
//       hash,
//       raw,
//       sender,
//       nonce,
//       to,
//       value,
//       data,
//       gas: parsed.gas ?? 0n,
//       maxFeePerGas: parsed.maxFeePerGas ?? 0n,
//       maxPriorityFeePerGas: parsed.maxPriorityFeePerGas ?? 0n,
//       canRevert: options.canRevert,
//       sequence: this.sequence++,
//       maxBlockNumber: Number(currentBlock) + 1 + options.blockRange,
//       status: 'PENDING',
//     };
//     this.txs.set(hash, tx);
//     this.senderByKey.set(senderKey, sender);
//     const bucketKey = `${senderKey}:${nonce}`;
//     this.bucket.set(bucketKey, [...(this.bucket.get(bucketKey) ?? []), hash]);
//     this.highestAcceptedNonce.set(senderKey, Math.max(privateMax ?? -1, nonce));
//     return hash;
//   }

//   /**
//    * `eth_getTransactionCount(address, "pending")` reveals the private nonce chain only when the caller signs the
//    * request with `address`'s own key; every other read (a different block tag, or no valid signature) sees only
//    * Anvil's confirmed nonce, matching what an unauthenticated Protect read exposes.
//    */
//   private async getTransactionCountRpc(
//     address: Address,
//     blockTag: string,
//     headers: http.IncomingHttpHeaders,
//     rawBody: Buffer,
//   ): Promise<Hex> {
//     const onChainNonce = await this.chain.getTransactionCount({ address, blockTag: 'latest' });
//     if (blockTag !== 'pending' || !(await this.isAuthorizedFor(address, headers, rawBody))) {
//       return numberToHex(onChainNonce);
//     }
//     const privateMax = this.highestAcceptedNonce.get(address.toLowerCase());
//     return numberToHex(privateMax === undefined ? onChainNonce : Math.max(onChainNonce, privateMax + 1));
//   }

//   private async isAuthorizedFor(address: Address, headers: http.IncomingHttpHeaders, rawBody: Buffer): Promise<boolean> {
//     const header = headers['x-flashbots-signature'];
//     if (typeof header !== 'string') {
//       return false;
//     }
//     const separator = header.indexOf(':');
//     if (separator < 0) {
//       return false;
//     }
//     const signer = header.slice(0, separator);
//     const signature = header.slice(separator + 1) as Hex;
//     if (signer.toLowerCase() !== address.toLowerCase()) {
//       return false;
//     }
//     try {
//       const recovered = await recoverMessageAddress({ message: { raw: keccak256(rawBody) }, signature });
//       return recovered.toLowerCase() === signer.toLowerCase();
//     } catch {
//       return false;
//     }
//   }

//   private dispatch(
//     method: string,
//     params: unknown[],
//     options: { canRevert: boolean; blockRange: number },
//     headers: http.IncomingHttpHeaders,
//     rawBody: Buffer,
//   ): Promise<unknown> {
//     if (method === 'eth_sendRawTransaction') {
//       return this.submitRawTransaction(params[0] as Hex, options);
//     }
//     if (method === 'eth_getTransactionCount') {
//       const [address, blockTag] = params as [Address, string];
//       return this.getTransactionCountRpc(address, blockTag, headers, rawBody);
//     }
//     if (method === 'eth_cancelPrivateTransaction') {
//       const [first] = params as [Hex | { txHash: Hex }];
//       const hash = typeof first === 'string' ? first : first.txHash;
//       return Promise.resolve(this.cancel(hash));
//     }
//     // Every other method (chain reads, evm_* controls, ...) proxies straight through to Anvil.
//     return this.chain.request({ method, params } as never);
//   }

//   private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
//     const url = new URL(req.url ?? '/', 'http://localhost');
//     if (req.method === 'GET' && url.pathname.startsWith('/tx/')) {
//       this.respondJson(res, 200, this.getStatus(url.pathname.slice('/tx/'.length) as Hex));
//       return;
//     }

//     const chunks: Buffer[] = [];
//     for await (const chunk of req) {
//       chunks.push(chunk as Buffer);
//     }
//     const rawBody = Buffer.concat(chunks);

//     let id: unknown = null;
//     try {
//       const request = JSON.parse(rawBody.toString('utf8')) as { id: unknown; method: string; params?: unknown[] };
//       id = request.id;
//       const options = {
//         canRevert: url.searchParams.get('canRevert') === 'true',
//         blockRange: Number(url.searchParams.get('blockRange') ?? this.defaultBlockRange),
//       };
//       const result = await this.dispatch(request.method, request.params ?? [], options, req.headers, rawBody);
//       this.respondJson(res, 200, { jsonrpc: '2.0', id, result });
//     } catch (error) {
//       const message = error instanceof Error ? error.message : String(error);
//       this.respondJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32000, message } });
//     }
//   }

//   private respondJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
//     res.writeHead(statusCode, { 'content-type': 'application/json' });
//     res.end(JSON.stringify(body, (_key, value) => (typeof value === 'bigint' ? value.toString() : value)));
//   }
// }
