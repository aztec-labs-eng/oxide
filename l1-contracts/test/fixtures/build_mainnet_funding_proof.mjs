// Snapshots a real mainnet USDC funding proof into a JSON fixture for FundingProofGasTest, produced by the same
// buildFundingProof the relayer submits with (requires yarn-project/oxide-relayer/dest to be built).
//
// The committed fixtures pin the two gas extremes of a mainnet USDC funding, picked from a survey of 160 blocks
// spread across the 8000-block provable window (13,852 USDC Transfers, sampled 2026-08-04). Depth percentiles:
// txIndex p50=135 p95=610 max=1176; within-receipt log index p50=4 p95=175 max=499; receipts/block p50=311 p95=869
// max=1419; receipt bytes p50=3287 p95=66527 max=78773; proof nodes p95=7.
//
//   mainnet_funding_proof_deep.json — at/above p95 on both depth axes (txIndex 904 of 1090, receipt log 175 of
//   194, 7-node trie walk):
//     node build_mainnet_funding_proof.mjs \
//       0xe30646b1a05eb3a5a031c21ff12f3f304752f6da5cc90217afd079539f392fec 1106 mainnet_funding_proof_deep.json
//   mainnet_funding_proof_big_receipt.json — largest receipt seen in the window (500 logs, 78,773-byte leaf,
//   transfer at receipt log 176):
//     node build_mainnet_funding_proof.mjs \
//       0x238cff9b73d85fecf133d062f24f46929d22f5130b7bd3072086827232200183 378 mainnet_funding_proof_big_receipt.json
//
// Usage: ETH_RPC_URL=<mainnet rpc> node build_mainnet_funding_proof.mjs <txHash> <blockScopedLogIndex> <outFile>
import { writeFileSync } from 'node:fs';

import { buildFundingProof } from '../../../yarn-project/oxide-relayer/dest/deposits/funding_proof.js';

const [txHash, logIndexArg, outFile] = process.argv.slice(2);
const rpcUrl = process.env.ETH_RPC_URL;
if (!rpcUrl || !txHash || logIndexArg === undefined || !outFile) {
  console.error(
    'usage: ETH_RPC_URL=<mainnet rpc> node build_mainnet_funding_proof.mjs <txHash> <blockScopedLogIndex> <outFile>',
  );
  process.exit(1);
}

let rpcId = 0;
const rpc = {
  async request({ method, params }) {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    });
    const body = await res.json();
    if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
    return body.result;
  },
};

const receipt = await rpc.request({ method: 'eth_getTransactionReceipt', params: [txHash] });
if (!receipt) throw new Error(`no receipt for ${txHash}`);
const log = receipt.logs.find(l => Number(l.logIndex) === Number(logIndexArg));
if (!log) throw new Error(`log ${logIndexArg} not in receipt of ${txHash}`);

const { proof, funder, amount, fundingId } = await buildFundingProof(rpc, {
  txHash,
  logIndex: Number(logIndexArg),
});

const out = {
  blockNumber: Number(proof.blockNumber),
  header: proof.header,
  txIndex: Number(proof.txIndex),
  receiptProof: proof.receiptProof,
  logIndex: Number(proof.logIndex),
  token: log.address,
  recipient: `0x${log.topics[2].slice(-40)}`,
  funder,
  amount: amount.toString(),
  fundingId,
  sourceTxHash: txHash,
};
const path = new URL(`./${outFile}`, import.meta.url).pathname;
writeFileSync(path, `${JSON.stringify(out, null, 2)}\n`);
console.log(
  `wrote ${path}: block ${out.blockNumber}, txIndex ${out.txIndex}, receipt log ${out.logIndex}, ` +
    `${out.receiptProof.length} proof nodes, ${out.receiptProof.reduce((a, n) => a + (n.length - 2) / 2, 0)} proof bytes`,
);
