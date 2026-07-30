import { createMPT, verifyMerkleProof } from '@ethereumjs/mpt';
import { RLP } from '@ethereumjs/rlp';
import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'fs';
import { type Hex, hexToBytes, keccak256 } from 'viem';

import {
  type RawRpcBlock,
  type RawRpcReceipt,
  type RpcTransport,
  buildFundingProof,
  computeFundingId,
  encodeBlockHeader,
  encodeReceipt,
} from './funding_proof.js';

// A real Hoodi block (7 receipts: EIP-1559 and blob txs, 12 logs) captured raw from JSON-RPC. Encoding either
// the header or the receipts differently from consensus makes the hash/root assertions fail, so these tests pin the
// encodings to the real chain, not to this module's own output.
const block = JSON.parse(readFileSync(new URL('./fixtures/hoodi_block.json', import.meta.url), 'utf8')) as RawRpcBlock;
const receipts = JSON.parse(
  readFileSync(new URL('./fixtures/hoodi_receipts.json', import.meta.url), 'utf8'),
) as (RawRpcReceipt & { blockHash: Hex; blockNumber: Hex })[];

const fixtureRpc: RpcTransport = {
  request: ({ method, params }) => {
    switch (method) {
      case 'eth_getTransactionReceipt':
        return Promise.resolve(receipts.find(r => r.transactionHash === params![0]) ?? null);
      case 'eth_getBlockByHash':
        return Promise.resolve(params![0] === block.hash ? block : null);
      case 'eth_getBlockReceipts':
        return Promise.resolve(params![0] === block.hash ? receipts : null);
      default:
        return Promise.reject(new Error(`unexpected method ${method}`));
    }
  },
};

async function receiptsTrie() {
  const trie = await createMPT();
  for (const r of receipts) {
    await trie.put(RLP.encode(BigInt(r.transactionIndex)), encodeReceipt(r));
  }
  return trie;
}

describe('encodeBlockHeader', () => {
  it('re-encodes the raw RPC block to the header its hash commits to', () => {
    expect(keccak256(encodeBlockHeader(block))).toBe(block.hash);
  });
});

describe('encodeReceipt', () => {
  it('re-encodes all block receipts to the trie the receiptsRoot commits to', async () => {
    const trie = await receiptsTrie();
    expect(`0x${Buffer.from(trie.root()).toString('hex')}`).toBe(block.receiptsRoot);
  });

  it('encodes a legacy receipt without a type prefix', () => {
    const legacy: RawRpcReceipt = {
      type: '0x0',
      status: '0x1',
      cumulativeGasUsed: '0x5208',
      logsBloom: `0x${'00'.repeat(256)}`,
      logs: [],
      transactionIndex: '0x0',
      transactionHash: `0x${'00'.repeat(32)}`,
    };
    const encoded = encodeReceipt(legacy);
    // Starts at the RLP list prefix, and an absent `type` means the same legacy encoding.
    expect(encoded[0]).toBeGreaterThanOrEqual(0xc0);
    expect(encodeReceipt({ ...legacy, type: undefined })).toEqual(encoded);
  });
});

const TRANSFER_TOPIC = keccak256(Buffer.from('Transfer(address,address,uint256)'));

describe('buildFundingProof', () => {
  // The last ERC-20 Transfer log of a multi-log receipt that is not the block's first, so both index translations
  // (txIndex key, block-scoped -> receipt-scoped logIndex) are exercised on nonzero values.
  const receipt = receipts.find(
    r => BigInt(r.transactionIndex) > 0n && r.logs.some(l => l.topics[0] === TRANSFER_TOPIC && l.topics.length === 3),
  )!;
  const log = [...receipt.logs].reverse().find(l => l.topics[0] === TRANSFER_TOPIC && l.topics.length === 3)!;

  it('builds a proof that resolves to the funding receipt under the receiptsRoot', async () => {
    const built = await buildFundingProof(fixtureRpc, {
      txHash: receipt.transactionHash,
      logIndex: Number(log.logIndex),
    });

    expect(built.proof.blockNumber).toBe(BigInt(block.number));
    expect(built.proof.header).toBe(encodeBlockHeader(block));
    expect(built.proof.txIndex).toBe(BigInt(receipt.transactionIndex));
    expect(built.proof.logIndex).toBe(BigInt(receipt.logs.indexOf(log)));
    expect(built.funder).toBe(`0x${log.topics[1].slice(-40)}`);
    expect(built.amount).toBe(BigInt(log.data));
    expect(built.fundingId).toBe(
      computeFundingId(block.hash, BigInt(receipt.transactionIndex), BigInt(receipt.logs.indexOf(log))),
    );

    // The proof chains from the receiptsRoot (its first node hashes to it) down to the encoded receipt.
    expect(keccak256(built.proof.receiptProof[0])).toBe(block.receiptsRoot);
    const value = await verifyMerkleProof(
      RLP.encode(BigInt(receipt.transactionIndex)),
      built.proof.receiptProof.map(node => hexToBytes(node)),
    );
    expect(Buffer.from(value!).toString('hex')).toBe(Buffer.from(encodeReceipt(receipt)).toString('hex'));
  });

  it('rejects a log index the receipt does not contain', async () => {
    await expect(buildFundingProof(fixtureRpc, { txHash: receipt.transactionHash, logIndex: 100_000 })).rejects.toThrow(
      /not found in receipt/,
    );
  });

  it('rejects a log that is not an ERC-20 Transfer', async () => {
    const nonTransfer = receipts
      .flatMap(r => r.logs.map(l => ({ txHash: r.transactionHash, log: l })))
      .find(({ log: l }) => l.topics[0] !== TRANSFER_TOPIC || l.topics.length !== 3)!;
    await expect(
      buildFundingProof(fixtureRpc, { txHash: nonTransfer.txHash, logIndex: Number(nonTransfer.log.logIndex) }),
    ).rejects.toThrow(/not an ERC-20 Transfer/);
  });

  it('rejects an unknown funding tx', async () => {
    await expect(buildFundingProof(fixtureRpc, { txHash: `0x${'11'.repeat(32)}`, logIndex: 0 })).rejects.toThrow(
      /no receipt/,
    );
  });
});

describe('computeFundingId', () => {
  it('is keccak over blockHash, txIndex, and receipt-scoped logIndex', () => {
    const id = computeFundingId(block.hash, 3n, 1n);
    expect(id).toBe(
      keccak256(`0x${block.hash.slice(2)}${3n.toString(16).padStart(64, '0')}${1n.toString(16).padStart(64, '0')}`),
    );
  });
});
