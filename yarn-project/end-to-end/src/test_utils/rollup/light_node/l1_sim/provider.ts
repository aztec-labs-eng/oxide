import type { Block } from '@ethereumjs/block';
import type { TypedTransaction } from '@ethereumjs/tx';
import { bytesToHex } from '@ethereumjs/util';

import {
  type BlockOverrides,
  type CallRequest,
  type L1Chain,
  type LogEntry,
  type MinedTx,
  type StateOverrides,
  applyStateOverrides,
  revertError,
  rpcError,
} from './l1_chain.js';

type Hex = `0x${string}`;

/** An EIP-1193 provider: what viem's `custom()` transport and the page's wallet adapters call. */
export interface L1Provider {
  request(args: { method: string; params?: unknown[] | Record<string, unknown> }): Promise<unknown>;
  /**
   * Runs `step` in the requests' own order, with no request between its reads and writes: for a caller in this process
   * that writes the chain directly beside callers over JSON-RPC.
   */
  exclusive<T>(step: () => Promise<T>): Promise<T>;
}

const hex = (n: bigint | number) => `0x${n.toString(16)}` as Hex;
const big = (value: unknown) => (value === undefined || value === null ? undefined : BigInt(value as string));

/**
 * The JSON-RPC surface over an {@link L1Chain}: the reads, sends and
 * simulations the app, viem and the deploy scripts make, plus anvil's and
 * hardhat's cheat codes. In process, so no server; {@link serveHttp} wraps it
 * for tools that need a URL (forge).
 */
export function createL1Provider(chain: L1Chain): L1Provider {
  const blockNumberOf = (tag: unknown): number => {
    const head = Number(chain.head.header.number);
    if (tag === undefined || tag === null) return head;
    if (tag === 'safe' || tag === 'finalized') return chain.taggedBlock(tag);
    if (typeof tag === 'object') {
      const { blockHash, blockNumber } = tag as { blockHash?: Hex; blockNumber?: Hex };
      if (blockHash) {
        const block = chain.blockByHashHex(blockHash);
        if (!block) throw rpcError(-32001, `l1-sim: unknown block ${blockHash}`);
        return Number(block.header.number);
      }
      return blockNumberOf(blockNumber);
    }
    switch (tag) {
      case 'latest':
      case 'pending':
        return head;
      case 'earliest':
        return 0;
    }
    if (typeof tag === 'string' && tag.length === 66) return blockNumberOf({ blockHash: tag });
    const number = Number(BigInt(tag as string));
    if (number > head) throw rpcError(-32001, `l1-sim: block ${number} is past the head ${head}`);
    return number;
  };

  const handlers: Record<string, (params: unknown[]) => Promise<unknown> | unknown> = {
    web3_clientVersion: () => 'zkmoney-l1-sim/0',
    net_version: () => String(chain.chainId),
    eth_chainId: () => hex(chain.chainId),
    eth_syncing: () => false,
    eth_accounts: () => chain.devAddresses(),
    eth_requestAccounts: () => chain.devAddresses(),
    eth_blockNumber: () => hex(chain.head.header.number),
    eth_gasPrice: () => hex(chain.nextBlockBaseFee() + 1_000_000_000n),
    eth_maxPriorityFeePerGas: () => hex(1_000_000_000n),
    eth_blobBaseFee: () => hex(1n),
    eth_feeHistory: ([count, newest]) => {
      const last = blockNumberOf(newest);
      const first = Math.max(0, last - Number(BigInt(count as string)) + 1);
      const blocks = Array.from({ length: last - first + 1 }, (_, i) => chain.blockAt(first + i)!);
      return {
        oldestBlock: hex(first),
        baseFeePerGas: [...blocks.map(b => hex(b.header.baseFeePerGas ?? 0n)), hex(chain.nextBlockBaseFee())],
        gasUsedRatio: blocks.map(b => Number(b.header.gasUsed) / Number(b.header.gasLimit)),
        reward: blocks.map(() => [hex(1_000_000_000n)]),
      };
    },
    eth_getBalance: async ([address, tag]) => hex(await chain.getBalance(address as Hex, blockNumberOf(tag))),
    eth_getTransactionCount: async ([address, tag]) =>
      hex(
        tag === 'pending'
          ? await chain.pendingNonce(address as Hex)
          : await chain.getNonce(address as Hex, blockNumberOf(tag)),
      ),
    eth_getCode: ([address, tag]) => chain.getCode(address as Hex, blockNumberOf(tag)),
    eth_getStorageAt: ([address, slot, tag]) =>
      chain.getStorageAt(address as Hex, BigInt(slot as string), blockNumberOf(tag)),
    eth_getAccountInfo: async ([address, tag]) => {
      const block = blockNumberOf(tag);
      return {
        balance: hex(await chain.getBalance(address as Hex, block)),
        nonce: hex(await chain.getNonce(address as Hex, block)),
        code: await chain.getCode(address as Hex, block),
      };
    },
    eth_getBlockByNumber: ([tag, full]) => {
      const block = chain.blockAt(blockNumberOf(tag));
      return block ? formatBlock(chain, block, Boolean(full)) : null;
    },
    eth_getBlockByHash: ([hash, full]) => {
      const block = chain.blockByHashHex(hash as Hex);
      return block ? formatBlock(chain, block, Boolean(full)) : null;
    },
    eth_getTransactionByHash: ([hash]) => {
      const found = chain.txObject(hash as Hex);
      if (found) return formatTx(chain, found.mined);
      const pending = chain.pendingTx(hash as Hex);
      return pending ? formatPendingTx(pending) : null;
    },
    eth_getTransactionReceipt: ([hash]) => {
      const mined = chain.minedTx(hash as Hex);
      return mined ? formatReceipt(chain, mined) : null;
    },
    eth_getLogs: ([filter]) => {
      const f = (filter ?? {}) as {
        fromBlock?: unknown;
        toBlock?: unknown;
        blockHash?: Hex;
        address?: Hex | Hex[];
      };
      return chain
        .getLogs({
          fromBlock: f.blockHash ? undefined : blockNumberOf(f.fromBlock ?? 'latest'),
          toBlock: f.blockHash ? undefined : blockNumberOf(f.toBlock ?? 'latest'),
          blockHash: f.blockHash,
          address: f.address,
          topics: (filter as { topics?: (Hex | Hex[] | null)[] }).topics,
        })
        .map(formatLog);
    },
    eth_call: async ([request, tag, stateOverride, blockOverride]) => {
      const outcome = await chain.call(callRequest(request), blockNumberOf(tag), {
        state: stateOverrides(stateOverride),
        block: blockOverrides(blockOverride),
      });
      if (!outcome.ok && process.env.L1SIM_DEBUG)
        console.log(
          '[l1sim] eth_call failed',
          JSON.stringify(request).slice(0, 200),
          outcome.error,
          outcome.returnData.slice(0, 300),
          outcome.gasUsed,
        );
      if (!outcome.ok) throw revertError(outcome);
      return outcome.returnData;
    },
    eth_estimateGas: async ([request, tag, stateOverride]) =>
      hex(await chain.estimateGas(callRequest(request), blockNumberOf(tag), stateOverrides(stateOverride))),
    eth_sendRawTransaction: ([raw]) => chain.sendRawTransaction(raw as Hex),
    eth_sendTransaction: ([request]) => {
      const r = request as Record<string, unknown>;
      return chain.sendTransaction({
        ...callRequest(r),
        from: r.from as Hex,
        nonce: big(r.nonce),
        maxFeePerGas: big(r.maxFeePerGas),
        maxPriorityFeePerGas: big(r.maxPriorityFeePerGas),
      });
    },
    eth_simulateV1: async ([payload, tag]) => simulateV1(chain, payload as SimulatePayload, blockNumberOf(tag)),

    // anvil / hardhat cheat codes
    anvil_setBalance: ([address, balance]) => chain.setBalance(address as Hex, BigInt(balance as string)),
    anvil_setNonce: ([address, nonce]) => chain.setNonce(address as Hex, BigInt(nonce as string)),
    anvil_setCode: ([address, code]) => chain.setCode(address as Hex, code as Hex),
    anvil_setStorageAt: ([address, slot, value]) =>
      chain.setStorageAt(address as Hex, BigInt(slot as string), value as Hex).then(() => true),
    anvil_impersonateAccount: ([address]) => chain.impersonate(address as Hex, true),
    anvil_stopImpersonatingAccount: ([address]) => chain.impersonate(address as Hex, false),
    anvil_mine: async ([count, interval]) => {
      const n = count === undefined ? 1 : Number(BigInt(count as string));
      for (let i = 0; i < n; i++) {
        if (interval !== undefined && i > 0) chain.increaseTime(Number(BigInt(interval as string)));
        await chain.mineEmpty();
      }
    },
    anvil_getAutomine: () => chain.automine,
    anvil_setAutomine: ([on]) => {
      chain.automine = Boolean(on);
      return null;
    },
    anvil_dropTransaction: ([hash]) => chain.dropTransaction(hash as Hex),
    anvil_getIntervalMining: () => 0,
    anvil_setIntervalMining: () => null,
    anvil_setBlockTimestampInterval: ([seconds]) => chain.setBlockTimestampInterval(Number(seconds)),
    anvil_removeBlockTimestampInterval: () => chain.setBlockTimestampInterval(null),
    evm_mine: async ([timestamp]) => {
      if (timestamp !== undefined) chain.setNextBlockTimestamp(Number(BigInt(timestamp as string)));
      await chain.mineEmpty();
      return '0x0';
    },
    evm_setNextBlockTimestamp: ([timestamp]) => chain.setNextBlockTimestamp(Number(BigInt(timestamp as string))),
    evm_increaseTime: ([seconds]) => hex(chain.increaseTime(Number(BigInt(seconds as string)))),
    anvil_setNextBlockBaseFeePerGas: ([fee]) => {
      chain.setNextBlockBaseFee(BigInt(fee as string));
      return null;
    },
  };
  for (const [anvil, hardhat] of [
    ['anvil_setBalance', 'hardhat_setBalance'],
    ['anvil_setNonce', 'hardhat_setNonce'],
    ['anvil_setCode', 'hardhat_setCode'],
    ['anvil_setStorageAt', 'hardhat_setStorageAt'],
    ['anvil_impersonateAccount', 'hardhat_impersonateAccount'],
    ['anvil_stopImpersonatingAccount', 'hardhat_stopImpersonatingAccount'],
    ['anvil_mine', 'hardhat_mine'],
    ['anvil_setAutomine', 'evm_setAutomine'],
    ['anvil_dropTransaction', 'hardhat_dropTransaction'],
    ['anvil_setNextBlockBaseFeePerGas', 'hardhat_setNextBlockBaseFeePerGas'],
  ])
    handlers[hardhat] = handlers[anvil];

  // One request at a time: every write mines, and a read mid-mine would see half a block.
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(step: () => Promise<T>): Promise<T> => {
    const run = queue.then(step);
    // The tail only orders the steps; each caller's promise carries its own step's failure.
    queue = Promise.allSettled([run]);
    return run;
  };
  return {
    request({ method, params }) {
      const handler = handlers[method];
      if (!handler) return Promise.reject(rpcError(-32601, `l1-sim: method ${method} is not supported`));
      const args = Array.isArray(params) ? params : params === undefined ? [] : [params];
      return exclusive(async () => handler(args)).then(result => (result === undefined ? null : result));
    },
    exclusive,
  };
}

function callRequest(value: unknown): CallRequest {
  const r = (value ?? {}) as Record<string, unknown>;
  return {
    from: r.from as Hex | undefined,
    to: (r.to as Hex | undefined) ?? null,
    data: (r.data ?? r.input) as Hex | undefined,
    value: big(r.value),
    gas: big(r.gas),
    gasPrice: big(r.gasPrice),
    maxFeePerGas: big(r.maxFeePerGas),
    maxPriorityFeePerGas: big(r.maxPriorityFeePerGas),
  };
}

function stateOverrides(value: unknown): StateOverrides | undefined {
  if (!value) return undefined;
  const out: StateOverrides = {};
  for (const [address, o] of Object.entries(value as Record<string, Record<string, unknown>>)) {
    out[address] = {
      balance: big(o.balance),
      nonce: big(o.nonce),
      code: o.code as Hex | undefined,
      state: o.state as Record<string, Hex> | undefined,
      stateDiff: o.stateDiff as Record<string, Hex> | undefined,
    };
  }
  return out;
}

function blockOverrides(value: unknown): BlockOverrides | undefined {
  if (!value) return undefined;
  const o = value as Record<string, unknown>;
  return {
    number: big(o.number),
    time: big(o.time),
    baseFeePerGas: big(o.baseFeePerGas),
    gasLimit: big(o.gasLimit),
    feeRecipient: o.feeRecipient as Hex | undefined,
  };
}

interface SimulatePayload {
  blockStateCalls: { blockOverrides?: unknown; stateOverrides?: unknown; calls?: unknown[] }[];
  validation?: boolean;
  returnFullTransactions?: boolean;
}

/**
 * eth_simulateV1: each entry is a block of calls on one view, overrides
 * applied first, state carried from block to block, nothing kept.
 */
async function simulateV1(chain: L1Chain, payload: SimulatePayload, baseBlock: number): Promise<unknown[]> {
  const view = chain.view(baseBlock);
  const parent = chain.blockAt(baseBlock)!.header;
  const out: unknown[] = [];
  let number = parent.number;
  let time = parent.timestamp;
  for (const entry of payload.blockStateCalls) {
    const overrides = blockOverrides(entry.blockOverrides) ?? {};
    number = overrides.number ?? number + 1n;
    time = overrides.time ?? time + 1n;
    const state = stateOverrides(entry.stateOverrides);
    if (state) await applyStateOverrides(view, state);
    const calls = (entry.calls ?? []).map(callRequest);
    const outcomes = await chain.runCalls(view, baseBlock, calls, { ...overrides, number, time });
    if (process.env.L1SIM_DEBUG)
      for (const o of outcomes)
        if (!o.ok) console.log('[l1sim] simulateV1 call failed', o.error, o.returnData, o.gasUsed);
    const gasUsed = outcomes.reduce((sum, o) => sum + o.gasUsed, 0n);
    out.push({
      number: hex(number),
      hash: bytesToHex(new Uint8Array(32)),
      timestamp: hex(time),
      gasLimit: hex(overrides.gasLimit ?? parent.gasLimit),
      gasUsed: hex(gasUsed),
      baseFeePerGas: hex(overrides.baseFeePerGas ?? 0n),
      transactions: [],
      calls: outcomes.map(o => ({
        status: o.ok ? '0x1' : '0x0',
        returnData: o.returnData,
        gasUsed: hex(o.gasUsed),
        logs: o.logs.map((log, i) => ({
          ...log,
          logIndex: hex(i),
          blockNumber: hex(number),
          removed: false,
        })),
        ...(o.ok
          ? {}
          : {
              error: {
                code: o.error === 'revert' ? 3 : -32015,
                message: o.error,
                data: o.returnData,
              },
            }),
      })),
    });
  }
  return out;
}

function formatBlock(chain: L1Chain, block: Block, full: boolean) {
  const h = block.header;
  const number = Number(h.number);
  const hashes = chain.txHashesOf(number);
  return {
    number: hex(h.number),
    hash: bytesToHex(block.hash()),
    parentHash: bytesToHex(h.parentHash),
    sha3Uncles: bytesToHex(h.uncleHash),
    miner: h.coinbase.toString(),
    stateRoot: bytesToHex(h.stateRoot),
    transactionsRoot: bytesToHex(h.transactionsTrie),
    receiptsRoot: bytesToHex(h.receiptTrie),
    logsBloom: bytesToHex(h.logsBloom),
    difficulty: hex(h.difficulty),
    totalDifficulty: '0x0',
    gasLimit: hex(h.gasLimit),
    gasUsed: hex(h.gasUsed),
    timestamp: hex(h.timestamp),
    extraData: bytesToHex(h.extraData),
    mixHash: bytesToHex(h.mixHash),
    nonce: bytesToHex(h.nonce),
    baseFeePerGas: h.baseFeePerGas === undefined ? undefined : hex(h.baseFeePerGas),
    withdrawalsRoot: h.withdrawalsRoot ? bytesToHex(h.withdrawalsRoot) : undefined,
    withdrawals: [],
    blobGasUsed: h.blobGasUsed === undefined ? undefined : hex(h.blobGasUsed),
    excessBlobGas: h.excessBlobGas === undefined ? undefined : hex(h.excessBlobGas),
    parentBeaconBlockRoot: h.parentBeaconBlockRoot ? bytesToHex(h.parentBeaconBlockRoot) : undefined,
    requestsHash: h.requestsHash ? bytesToHex(h.requestsHash) : undefined,
    size: hex(block.serialize().length),
    uncles: [],
    transactions: full ? hashes.map(hash => formatTx(chain, chain.minedTx(hash)!)) : hashes,
  };
}

function formatTx(chain: L1Chain, mined: MinedTx) {
  const { tx } = chain.txObject(mined.hash)!;
  const json = tx.toJSON() as Record<string, unknown>;
  const block = chain.blockAt(mined.blockNumber)!;
  return {
    ...json,
    type: hex(tx.type),
    hash: mined.hash,
    from: mined.from,
    to: mined.to,
    gas: json.gasLimit,
    input: json.data,
    gasPrice: hex(mined.effectiveGasPrice),
    blockHash: bytesToHex(block.hash()),
    blockNumber: hex(mined.blockNumber),
    transactionIndex: hex(mined.index),
  };
}

function formatPendingTx(tx: TypedTransaction) {
  const json = tx.toJSON() as Record<string, unknown>;
  return {
    ...json,
    type: hex(tx.type),
    hash: bytesToHex(tx.hash()),
    from: tx.getSenderAddress().toString(),
    to: tx.to ? tx.to.toString() : null,
    gas: json.gasLimit,
    input: json.data,
    gasPrice: json.maxFeePerGas ?? json.gasPrice,
    blockHash: null,
    blockNumber: null,
    transactionIndex: null,
  };
}

function formatReceipt(chain: L1Chain, mined: MinedTx) {
  const blockHash = bytesToHex(chain.blockAt(mined.blockNumber)!.hash());
  const logs = chain.getLogs({ blockHash: blockHash as Hex }).filter(log => log.transactionHash === mined.hash);
  return {
    transactionHash: mined.hash,
    transactionIndex: hex(mined.index),
    blockHash,
    blockNumber: hex(mined.blockNumber),
    from: mined.from,
    to: mined.to,
    contractAddress: mined.contractAddress,
    cumulativeGasUsed: hex(mined.cumulativeGasUsed),
    gasUsed: hex(mined.gasUsed),
    effectiveGasPrice: hex(mined.effectiveGasPrice),
    logsBloom: mined.logsBloom,
    status: hex(mined.status),
    type: hex(mined.type),
    logs: logs.map(formatLog),
  };
}

function formatLog(log: LogEntry) {
  return {
    address: log.address,
    topics: log.topics,
    data: log.data,
    blockNumber: hex(log.blockNumber),
    blockHash: log.blockHash,
    transactionHash: log.transactionHash,
    transactionIndex: hex(log.transactionIndex),
    logIndex: hex(log.logIndex),
    removed: false,
  };
}
