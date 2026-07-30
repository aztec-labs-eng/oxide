import type { FundingProofArg } from '@oxide/l1-contracts';

import { createMPT, createMerkleProof } from '@ethereumjs/mpt';
import { RLP } from '@ethereumjs/rlp';
import { type Hex, concatBytes, encodePacked, hexToBytes, keccak256 } from 'viem';

/** Prefixes `payload` with an EIP-2718 type byte. */
function prefixType(type: bigint, payload: Uint8Array): Uint8Array {
  return concatBytes([Uint8Array.of(Number(type)), payload]);
}

/**
 * How far back a funding transfer can still be proven on L1: the EIP-2935 history contract serves the last 8191
 * block hashes. Kept a little short of the limit so a proof built near the edge is still valid when it mines.
 */
export const PROVABLE_WINDOW_BLOCKS = 8000n;

/** Raw `eth_getBlockByHash` result, untouched by client formatters so every consensus field is present. */
export interface RawRpcBlock {
  hash: Hex;
  parentHash: Hex;
  sha3Uncles: Hex;
  miner: Hex;
  stateRoot: Hex;
  transactionsRoot: Hex;
  receiptsRoot: Hex;
  logsBloom: Hex;
  difficulty: Hex;
  number: Hex;
  gasLimit: Hex;
  gasUsed: Hex;
  timestamp: Hex;
  extraData: Hex;
  mixHash: Hex;
  nonce: Hex;
  baseFeePerGas?: Hex;
  withdrawalsRoot?: Hex;
  blobGasUsed?: Hex;
  excessBlobGas?: Hex;
  parentBeaconBlockRoot?: Hex;
  requestsHash?: Hex;
}

/** Raw `eth_getBlockReceipts` entry; only the consensus receipt fields plus position metadata. */
export interface RawRpcReceipt {
  type?: Hex;
  status: Hex;
  cumulativeGasUsed: Hex;
  logsBloom: Hex;
  logs: RawRpcLog[];
  transactionIndex: Hex;
  transactionHash: Hex;
}

export interface RawRpcLog {
  address: Hex;
  topics: Hex[];
  data: Hex;
  /** Block-scoped position, as JSON-RPC reports it. */
  logIndex: Hex;
}

/** A minimal JSON-RPC transport; both viem clients and `L1TxUtils` public clients satisfy it. */
export interface RpcTransport {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

/** The funding transfer to prove, as recorded at discovery time. */
export interface FundingLogRef {
  txHash: Hex;
  /** Block-scoped log index, as emitted by the RPC at discovery time. */
  logIndex: number;
}

/** keccak256("Transfer(address,address,uint256)") */
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/** A funding proof plus what the proven log says, so the caller can size and screen the sweep before submitting. */
export interface BuiltFundingProof {
  proof: FundingProofArg;
  /** `Transfer.from` — the address the sweep attributes the deposit to. */
  funder: Hex;
  /** `Transfer.value` — exactly what the sweep will relay. */
  amount: bigint;
  /** The sweep's replay-protection key; set once the SIPA sweeps this funding. */
  fundingId: Hex;
}

/**
 * Builds the `FundingProof` for one funding transfer: re-derives the block's receipts trie from
 * `eth_getBlockReceipts`, proves the funding receipt under the header's receiptsRoot, and re-encodes the header.
 * Both re-encodings are self-checked against the RPC-reported `receiptsRoot` and block hash, so a drifted encoding
 * fails loudly here instead of reverting on L1.
 */
export async function buildFundingProof(rpc: RpcTransport, ref: FundingLogRef): Promise<BuiltFundingProof> {
  const receipt = (await rpc.request({
    method: 'eth_getTransactionReceipt',
    params: [ref.txHash],
  })) as (RawRpcReceipt & { blockHash: Hex; blockNumber: Hex }) | null;
  if (!receipt) {
    throw new Error(`no receipt for funding tx ${ref.txHash}`);
  }

  const logIndex = receipt.logs.findIndex(log => Number(log.logIndex) === ref.logIndex);
  if (logIndex === -1) {
    throw new Error(`log ${ref.logIndex} not found in receipt of ${ref.txHash}`);
  }
  const log = receipt.logs[logIndex];
  if (log.topics.length !== 3 || log.topics[0] !== TRANSFER_TOPIC) {
    throw new Error(`log ${ref.logIndex} of ${ref.txHash} is not an ERC-20 Transfer`);
  }

  const [block, receipts] = (await Promise.all([
    rpc.request({ method: 'eth_getBlockByHash', params: [receipt.blockHash, false] }),
    rpc.request({ method: 'eth_getBlockReceipts', params: [receipt.blockHash] }),
  ])) as [RawRpcBlock | null, RawRpcReceipt[] | null];
  if (!block || !receipts) {
    throw new Error(`block ${receipt.blockHash} not available for funding proof`);
  }

  const header = encodeBlockHeader(block);
  if (keccak256(header) !== block.hash) {
    throw new Error(`re-encoded header of block ${Number(block.number)} does not hash to ${block.hash}`);
  }

  const trie = await createMPT();
  for (const r of receipts) {
    await trie.put(RLP.encode(BigInt(r.transactionIndex)), encodeReceipt(r));
  }
  const root = `0x${Buffer.from(trie.root()).toString('hex')}`;
  if (root !== block.receiptsRoot) {
    throw new Error(`re-built receipts trie root ${root} does not match ${block.receiptsRoot}`);
  }

  const txIndex = BigInt(receipt.transactionIndex);
  const proof = await createMerkleProof(trie, RLP.encode(txIndex));
  return {
    proof: {
      blockNumber: BigInt(block.number),
      header,
      txIndex,
      receiptProof: proof.map(node => `0x${Buffer.from(node).toString('hex')}` as Hex),
      logIndex: BigInt(logIndex),
    },
    funder: `0x${log.topics[1].slice(-40)}`,
    amount: BigInt(log.data === '0x' ? 0 : log.data),
    fundingId: computeFundingId(block.hash, txIndex, BigInt(logIndex)),
  };
}

/** The sweep's replay-protection key for a proven funding log: keccak(blockHash ‖ txIndex ‖ logIndexInReceipt). */
export function computeFundingId(blockHash: Hex, txIndex: bigint, logIndexInReceipt: bigint): Hex {
  return keccak256(encodePacked(['bytes32', 'uint256', 'uint256'], [blockHash, txIndex, logIndexInReceipt]));
}

/**
 * Re-encodes a raw RPC block into its consensus RLP header. Fields must follow the execution-spec order; the
 * post-Merge optional tail (baseFee, withdrawalsRoot, blob fields, beacon root, requestsHash) is appended only when
 * the RPC reports it. Callers verify `keccak256(header) == block.hash`, so any drift from the spec fails loudly.
 */
export function encodeBlockHeader(block: RawRpcBlock): Hex {
  const fields: Uint8Array[] = [
    hexToBytes(block.parentHash),
    hexToBytes(block.sha3Uncles),
    hexToBytes(block.miner),
    hexToBytes(block.stateRoot),
    hexToBytes(block.transactionsRoot),
    hexToBytes(block.receiptsRoot),
    hexToBytes(block.logsBloom),
    quantity(block.difficulty),
    quantity(block.number),
    quantity(block.gasLimit),
    quantity(block.gasUsed),
    quantity(block.timestamp),
    hexToBytes(block.extraData),
    hexToBytes(block.mixHash),
    hexToBytes(block.nonce),
  ];
  const optionalTail: (Uint8Array | undefined)[] = [
    block.baseFeePerGas === undefined ? undefined : quantity(block.baseFeePerGas),
    block.withdrawalsRoot === undefined ? undefined : hexToBytes(block.withdrawalsRoot),
    block.blobGasUsed === undefined ? undefined : quantity(block.blobGasUsed),
    block.excessBlobGas === undefined ? undefined : quantity(block.excessBlobGas),
    block.parentBeaconBlockRoot === undefined ? undefined : hexToBytes(block.parentBeaconBlockRoot),
    block.requestsHash === undefined ? undefined : hexToBytes(block.requestsHash),
  ];
  for (const optional of optionalTail) {
    if (optional === undefined) {
      break;
    }
    fields.push(optional);
  }
  return `0x${Buffer.from(RLP.encode(fields)).toString('hex')}`;
}

/** Consensus encoding of one receipt: the RLP payload, prefixed by the tx type byte for typed transactions. */
export function encodeReceipt(receipt: RawRpcReceipt): Uint8Array {
  const payload = RLP.encode([
    BigInt(receipt.status),
    BigInt(receipt.cumulativeGasUsed),
    hexToBytes(receipt.logsBloom),
    receipt.logs.map(log => [
      hexToBytes(log.address),
      log.topics.map(topic => hexToBytes(topic)),
      hexToBytes(log.data),
    ]),
  ]);
  const type = receipt.type ? BigInt(receipt.type) : 0n;
  return type === 0n ? payload : prefixType(type, payload);
}

/** Minimal big-endian bytes of an RPC quantity; zero is the empty byte string. */
function quantity(value: Hex): Uint8Array {
  return bigintToBytes(BigInt(value));
}

function bigintToBytes(value: bigint): Uint8Array {
  if (value === 0n) {
    return new Uint8Array(0);
  }
  let hex = value.toString(16);
  if (hex.length % 2) {
    hex = `0${hex}`;
  }
  return hexToBytes(`0x${hex}`);
}
