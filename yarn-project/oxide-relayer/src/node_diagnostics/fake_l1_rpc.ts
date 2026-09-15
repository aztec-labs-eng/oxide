import { type Server, createServer } from 'node:http';
import { type Abi, type Hex, decodeFunctionData, encodeFunctionResult, numberToHex } from 'viem';

export const REVERT = Symbol('revert');

export interface FakeL1Contract {
  abi: Abi;
  answers: Record<string, unknown>;
}

export interface FakeL1Log {
  address: Hex;
  topics: Hex[];
  data: Hex;
  blockNumber: number;
  transactionHash: Hex;
  logIndex: number;
}

export interface FakeL1Options {
  chainId?: number;
  blockNumber?: number;
  hashAt?: (blockNumber: number) => Hex;
  logs?: FakeL1Log[];
  contracts: Record<string, FakeL1Contract>;
}

export interface FakeL1Rpc {
  url: string;
  unknownCalls: string[];
  methods: string[];
  contractCalls: string[];
  counts(): Record<string, number>;
  reset(): void;
  advanceBlock(): void;
  setBlockNumber(blockNumber: number): void;
  stop(): Promise<void>;
}

interface JsonRpcRequest {
  id: number | string | null;
  method: string;
  params?: unknown[];
}

interface LogFilter {
  address?: string | string[];
  fromBlock?: string;
  toBlock?: string;
  topics?: unknown;
}

const GWEI = 1_000_000_000n;
const ZERO_HASH = `0x${'0'.repeat(64)}` as Hex;

export function defaultBlockHash(blockNumber: number): Hex {
  return `0x${blockNumber.toString(16).padStart(64, '0')}`;
}

export async function startFakeL1Rpc(options: FakeL1Options): Promise<FakeL1Rpc> {
  const chainId = options.chainId ?? 31337;
  const hashAt = options.hashAt ?? (() => ZERO_HASH);
  const logs = options.logs ?? [];
  let blockNumber = options.blockNumber ?? 100;
  const unknownCalls: string[] = [];
  const methods: string[] = [];
  const contractCalls: string[] = [];
  const contracts = new Map(
    Object.entries(options.contracts).map(([address, contract]) => [address.toLowerCase(), contract]),
  );

  const answerCall = (to: string, data: Hex): Hex | typeof REVERT | undefined => {
    const contract = contracts.get(to.toLowerCase());
    if (!contract) {
      unknownCalls.push(`${to}:${data.slice(0, 10)}`);
      return undefined;
    }
    let decoded: { functionName: string; args?: readonly unknown[] };
    try {
      decoded = decodeFunctionData({ abi: contract.abi, data });
    } catch {
      unknownCalls.push(`${to}:${data.slice(0, 10)}`);
      return undefined;
    }
    contractCalls.push(`${to}:${decoded.functionName}`);
    const answer = contract.answers[decoded.functionName];
    if (answer === undefined) {
      unknownCalls.push(`${to}:${decoded.functionName}`);
      return undefined;
    }
    if (answer === REVERT) {
      return REVERT;
    }
    const result =
      typeof answer === 'function' ? (answer as (args: readonly unknown[]) => unknown)(decoded.args ?? []) : answer;
    return encodeFunctionResult({ abi: contract.abi, functionName: decoded.functionName, result } as Parameters<
      typeof encodeFunctionResult
    >[0]);
  };

  const resolveBlockNumber = (tag: unknown): number | undefined => {
    if (typeof tag !== 'string' || tag === 'latest' || tag === 'pending' || tag === 'safe' || tag === 'finalized') {
      return blockNumber;
    }
    if (tag === 'earliest') {
      return 0;
    }
    const value = Number(BigInt(tag));
    return value > blockNumber ? undefined : value;
  };

  const matchesTopics = (log: FakeL1Log, topics: unknown): boolean =>
    !Array.isArray(topics) ||
    topics.every((topic, index) => {
      if (topic === null || topic === undefined) {
        return true;
      }
      const wanted = (Array.isArray(topic) ? topic : [topic]).map(t => String(t).toLowerCase());
      return wanted.includes((log.topics[index] ?? '').toLowerCase());
    });

  const getLogs = (filter: LogFilter) => {
    const addresses =
      filter.address === undefined
        ? undefined
        : new Set((Array.isArray(filter.address) ? filter.address : [filter.address]).map(a => a.toLowerCase()));
    const from = resolveBlockNumber(filter.fromBlock ?? 'earliest') ?? 0;
    const to = resolveBlockNumber(filter.toBlock ?? 'latest') ?? blockNumber;
    return logs
      .filter(
        log =>
          log.blockNumber >= from &&
          log.blockNumber <= to &&
          (addresses === undefined || addresses.has(log.address.toLowerCase())) &&
          matchesTopics(log, filter.topics),
      )
      .map(log => ({
        address: log.address,
        topics: log.topics,
        data: log.data,
        blockNumber: numberToHex(log.blockNumber),
        blockHash: hashAt(log.blockNumber),
        transactionHash: log.transactionHash,
        transactionIndex: '0x0',
        logIndex: numberToHex(log.logIndex),
        removed: false,
      }));
  };

  const handle = (request: JsonRpcRequest): { result?: unknown; error?: { code: number; message: string } } => {
    methods.push(request.method);
    const params = request.params ?? [];
    switch (request.method) {
      case 'eth_chainId':
        return { result: numberToHex(chainId) };
      case 'net_version':
        return { result: String(chainId) };
      case 'eth_blockNumber':
        return { result: numberToHex(blockNumber) };
      case 'eth_getBlockByNumber': {
        const number = resolveBlockNumber(params[0]);
        return { result: number === undefined ? null : fakeBlock(number, hashAt) };
      }
      case 'eth_getLogs':
        return { result: getLogs((params[0] ?? {}) as LogFilter) };
      case 'eth_simulateV1': {
        const blocks = ((params[0] as { blockStateCalls?: { calls?: unknown[] }[] })?.blockStateCalls ?? []).map(
          (block, index) => ({
            ...fakeBlock(blockNumber + index + 1, hashAt),
            calls: (block.calls ?? []).map(() => ({ status: '0x1', returnData: '0x', gasUsed: '0x5208', logs: [] })),
          }),
        );
        return { result: blocks };
      }
      case 'eth_getCode':
        return { result: '0x' };
      case 'eth_gasPrice':
      case 'eth_maxPriorityFeePerGas':
        return { result: numberToHex(GWEI) };
      case 'eth_feeHistory':
        return {
          result: {
            oldestBlock: numberToHex(blockNumber),
            baseFeePerGas: [numberToHex(GWEI), numberToHex(GWEI)],
            gasUsedRatio: [0.5],
            reward: [[numberToHex(GWEI)]],
          },
        };
      case 'eth_getBalance':
        return { result: numberToHex(10n * 10n ** 18n) };
      case 'eth_getTransactionCount':
        return { result: '0x0' };
      case 'eth_estimateGas':
        return { result: numberToHex(21_000) };
      case 'eth_newFilter':
      case 'eth_newBlockFilter':
        return { error: { code: -32601, message: `fake L1 does not support ${request.method}` } };
      case 'eth_call': {
        const call = params[0] as { to?: string; data?: Hex };
        const result = call?.to && call.data ? answerCall(call.to, call.data) : undefined;
        if (result === REVERT) {
          return { error: { code: 3, message: 'execution reverted: fake L1 reverts this call by design' } };
        }
        return result === undefined
          ? {
              error: {
                code: 3,
                message: `execution reverted: fake L1 has no answer for ${call?.to}:${call?.data?.slice(0, 10)}`,
              },
            }
          : { result };
      }
      default:
        unknownCalls.push(request.method);
        return { error: { code: -32601, message: `fake L1 does not support ${request.method}` } };
    }
  };

  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
    });
    req.on('end', () => {
      const body = JSON.parse(raw) as JsonRpcRequest | JsonRpcRequest[];
      const answer = (request: JsonRpcRequest) => ({ jsonrpc: '2.0', id: request.id, ...handle(request) });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    unknownCalls,
    methods,
    contractCalls,
    counts: () => {
      const counts: Record<string, number> = {};
      for (const method of methods) {
        counts[method] = (counts[method] ?? 0) + 1;
      }
      return counts;
    },
    reset: () => {
      methods.length = 0;
      contractCalls.length = 0;
      unknownCalls.length = 0;
    },
    advanceBlock: () => {
      blockNumber += 1;
    },
    setBlockNumber: next => {
      blockNumber = next;
    },
    stop: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close(err => (err ? reject(err) : resolve()));
      }),
  };
}

function fakeBlock(number: number, hashAt: (blockNumber: number) => Hex) {
  return {
    number: numberToHex(number),
    hash: hashAt(number),
    parentHash: number === 0 ? ZERO_HASH : hashAt(number - 1),
    timestamp: numberToHex(Math.floor(Date.now() / 1000)),
    baseFeePerGas: numberToHex(GWEI),
    gasLimit: numberToHex(30_000_000),
    gasUsed: '0x0',
    miner: `0x${'0'.repeat(40)}`,
    nonce: '0x0000000000000000',
    difficulty: '0x0',
    totalDifficulty: '0x0',
    extraData: '0x',
    logsBloom: `0x${'0'.repeat(512)}`,
    mixHash: ZERO_HASH,
    receiptsRoot: ZERO_HASH,
    sha3Uncles: ZERO_HASH,
    size: '0x0',
    stateRoot: ZERO_HASH,
    transactionsRoot: ZERO_HASH,
    transactions: [],
    uncles: [],
  };
}
