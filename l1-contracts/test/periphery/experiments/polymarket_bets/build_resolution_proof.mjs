
import { keccak256, concat, pad, toHex, toRlp, hexToBigInt, encodeFunctionData, decodeFunctionResult, parseAbi } from 'viem';

const POLYGON_RPC = process.env.POLYGON_RPC_URL ?? 'https://polygon-bor-rpc.publicnode.com';
const MAINNET_RPC = process.env.MAINNET_RPC_URL ?? 'https://ethereum-rpc.publicnode.com';
const ROOT_CHAIN = '0x86E4Dc95c7FBdBf52e33D563BbDB00823894C287';
const CHECKPOINT_ID_STEP = 10000n;

async function rpc(url, method, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(method + ': ' + JSON.stringify(body.error));
  return body.result;
}

async function rpcBatch(url, calls) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(calls.map(([method, params], id) => ({ jsonrpc: '2.0', id, method, params }))),
  });
  const body = await res.json();
  body.sort((a, b) => a.id - b.id);
  return body.map(r => {
    if (r.error) throw new Error(JSON.stringify(r.error));
    return r.result;
  });
}

function rlpUint(value) {
  const n = BigInt(value);
  if (n === 0n) return '0x';
  const hex = n.toString(16);
  return '0x' + (hex.length % 2 ? '0' + hex : hex);
}

function encodeReceipt(receipt) {
  const logs = receipt.logs.map(log => [log.address, log.topics, log.data]);
  const body = toRlp([rlpUint(receipt.status), rlpUint(receipt.cumulativeGasUsed), receipt.logsBloom, logs]);
  const type = Number(receipt.type);
  return type === 0 ? body : concat([toHex(type, { size: 1 }), body]);
}

function toNibbles(hex) {
  return [...hex.slice(2)].map(c => parseInt(c, 16));
}

function hexPrefix(nibbles, isLeaf) {
  const flag = (isLeaf ? 2 : 0) + (nibbles.length % 2);
  const all = nibbles.length % 2 ? [flag, ...nibbles] : [flag, 0, ...nibbles];
  let hex = '0x';
  for (let i = 0; i < all.length; i += 2) hex += ((all[i] << 4) | all[i + 1]).toString(16).padStart(2, '0');
  return hex;
}

function buildNode(entries, depth) {
  if (entries.length === 1) return [hexPrefix(entries[0].key.slice(depth), true), entries[0].value];
  let shared = 0;
  for (;;) {
    const nibble = entries[0].key[depth + shared];
    if (nibble === undefined || entries.some(e => e.key[depth + shared] !== nibble)) break;
    shared++;
  }
  if (shared > 0) return [hexPrefix(entries[0].key.slice(depth, depth + shared), false), nodeRef(buildNode(entries, depth + shared))];
  const branch = Array(17).fill('0x');
  for (let nibble = 0; nibble < 16; nibble++) {
    const group = entries.filter(e => e.key[depth] === nibble);
    if (group.length) branch[nibble] = nodeRef(buildNode(group, depth + 1));
  }
  const terminal = entries.find(e => e.key.length === depth);
  if (terminal) branch[16] = terminal.value;
  return branch;
}

function nodeRef(node) {
  const encoded = toRlp(node);
  return (encoded.length - 2) / 2 < 32 ? node : keccak256(encoded);
}

function proveTrie(entries, key) {
  const target = toNibbles(key);
  const proof = [];
  let node = buildNode(entries, 0);
  let depth = 0;
  const root = keccak256(toRlp(node));
  const resolve = ref => (typeof ref === 'string' ? null : ref);
  for (;;) {
    proof.push(toRlp(node));
    let next;
    if (node.length === 17) {
      if (depth === target.length) break;
      next = node[target[depth]];
      depth += 1;
    } else {
      const nibbles = toNibbles(node[0]);
      const isLeaf = nibbles[0] >= 2;
      const path = nibbles.slice(nibbles[0] % 2 ? 1 : 2);
      if (isLeaf) break;
      depth += path.length;
      next = node[1];
    }
    const inline = resolve(next);
    if (inline) {
      node = inline;
      continue;
    }
    node = findByHash(entries, next, target, depth);
  }
  return { root, proof };
}

function findByHash(entries, hash, target, depth) {
  const group = entries.filter(e => target.slice(0, depth).every((n, i) => e.key[i] === n));
  const node = buildNode(group, depth);
  if (keccak256(toRlp(node)) !== hash) throw new Error('trie walk mismatch');
  return node;
}

const rootChainAbi = parseAbi([
  'function headerBlocks(uint256) view returns (bytes32 root, uint256 start, uint256 end, uint256 createdAt, address proposer)',
  'function currentHeaderBlock() view returns (uint256)',
]);

async function rootChainCall(functionName, args, blockTag) {
  const data = encodeFunctionData({ abi: rootChainAbi, functionName, args });
  const result = await rpc(MAINNET_RPC, 'eth_call', [{ to: ROOT_CHAIN, data }, blockTag]);
  return decodeFunctionResult({ abi: rootChainAbi, functionName, data: result });
}

async function findCheckpoint(blockNumber, blockTag) {
  let lo = 1n;
  let hi = (await rootChainCall('currentHeaderBlock', [], blockTag)) / CHECKPOINT_ID_STEP;
  while (lo <= hi) {
    const mid = (lo + hi) / 2n;
    const [root, start, end, createdAt] = await rootChainCall('headerBlocks', [mid * CHECKPOINT_ID_STEP], blockTag);
    if (blockNumber < start) hi = mid - 1n;
    else if (blockNumber > end) lo = mid + 1n;
    else return { headerNumber: mid * CHECKPOINT_ID_STEP, root, start, end, createdAt };
  }
  throw new Error('block ' + blockNumber + ' is not checkpointed yet');
}

function checkpointLeaf(block) {
  return keccak256(concat([pad(block.number), pad(block.timestamp), block.transactionsRoot, block.receiptsRoot]));
}

async function checkpointProof(checkpoint, blockNumber) {
  const start = Number(checkpoint.start);
  const end = Number(checkpoint.end);
  const leaves = [];
  for (let from = start; from <= end; from += 100) {
    const calls = [];
    for (let n = from; n <= Math.min(from + 99, end); n++) calls.push(['eth_getBlockByNumber', [toHex(n), false]]);
    for (const block of await rpcBatch(POLYGON_RPC, calls)) leaves.push(checkpointLeaf(block));
  }
  let width = 1;
  while (width < leaves.length) width *= 2;
  let layer = leaves.concat(Array(width - leaves.length).fill(pad('0x0')));
  let index = Number(blockNumber) - start;
  const proof = [];
  while (layer.length > 1) {
    proof.push(layer[index ^ 1]);
    const next = [];
    for (let i = 0; i < layer.length; i += 2) next.push(keccak256(concat([layer[i], layer[i + 1]])));
    layer = next;
    index >>= 1;
  }
  if (layer[0] !== checkpoint.root) throw new Error('checkpoint root mismatch: ' + layer[0] + ' != ' + checkpoint.root);
  return proof;
}

export async function buildResolutionProof(txHash, conditionId, mainnetBlockTag = 'latest') {
  const receipt = await rpc(POLYGON_RPC, 'eth_getTransactionReceipt', [txHash]);
  const logIndex = receipt.logs.findIndex(log => log.topics[1]?.toLowerCase() === conditionId.toLowerCase());
  if (logIndex < 0) throw new Error('no log for condition ' + conditionId + ' in ' + txHash);
  const block = await rpc(POLYGON_RPC, 'eth_getBlockByNumber', [receipt.blockNumber, false]);
  const receipts = await rpc(POLYGON_RPC, 'eth_getBlockReceipts', [receipt.blockNumber]);
  const entries = receipts
    .filter(r => r.transactionHash !== '0x0000000000000000000000000000000000000000000000000000000000000000')
    .map(r => ({ key: toNibbles(toRlp(rlpUint(r.transactionIndex))), value: encodeReceipt(r) }));
  const receiptKey = toRlp(rlpUint(receipt.transactionIndex));
  const { root, proof: receiptProof } = proveTrie(entries, receiptKey);
  if (root !== block.receiptsRoot) throw new Error('receipts root mismatch: ' + root + ' != ' + block.receiptsRoot);
  const checkpoint = await findCheckpoint(hexToBigInt(block.number), mainnetBlockTag);
  const blockProof = await checkpointProof(checkpoint, hexToBigInt(block.number));
  return {
    txHash,
    conditionId,
    checkpointRoot: checkpoint.root,
    checkpointStart: Number(checkpoint.start),
    checkpointEnd: Number(checkpoint.end),
    checkpointCreatedAt: Number(checkpoint.createdAt),
    headerNumber: Number(checkpoint.headerNumber),
    blockNumber: Number(hexToBigInt(block.number)),
    blockTimestamp: Number(hexToBigInt(block.timestamp)),
    transactionsRoot: block.transactionsRoot,
    receiptsRoot: block.receiptsRoot,
    blockProof,
    transactionIndex: Number(hexToBigInt(receipt.transactionIndex)),
    receiptProof,
    logIndex,
    logData: receipt.logs[logIndex].data,
  };
}

if (import.meta.url === 'file://' + process.argv[1]) {
  const [txHash, conditionId, mainnetBlockTag] = process.argv.slice(2);
  const out = await buildResolutionProof(txHash, conditionId, mainnetBlockTag ?? 'latest');
  console.log(JSON.stringify(out, null, 2));
}
