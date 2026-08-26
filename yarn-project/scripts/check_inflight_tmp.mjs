import { readFileSync } from 'node:fs';
import { createPublicClient, hexToNumber, http, keccak256, stringToHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';

const rpcUrl = readFileSync('/tmp/infura-mainnet-url', 'utf8').trim();
const key1 = readFileSync('/tmp/private-key-funded-mainnet', 'utf8').trim();
const key2 = readFileSync('/tmp/private-key-funded-mainnet-2', 'utf8').trim();
const acc1 = privateKeyToAccount(key1);
const acc2 = privateKeyToAccount(key2);
const publicClient = createPublicClient({ chain: mainnet, transport: http(rpcUrl) });

async function signHeader(account, body) {
  const hashedBody = keccak256(stringToHex(body));
  const signature = await account.signMessage({ message: hashedBody });
  return `${account.address}:${signature}`;
}

async function protectPending(account) {
  const body = `{"jsonrpc":"2.0","method":"eth_getTransactionCount","params":["${account.address}","pending"],"id":1}`;
  const response = await fetch('https://rpc.flashbots.net/fast?blockRange=5&originId=oxide_job_race_probe', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Flashbots-Signature': await signHeader(account, body) },
    body,
  });
  const json = await response.json();
  if (json.error) {
    throw new Error(json.error.message);
  }
  return Number(hexToNumber(json.result));
}

async function nonceRow(label, account) {
  const [latest, pending, protect] = await Promise.all([
    publicClient.getTransactionCount({ address: account.address, blockTag: 'latest' }),
    publicClient.getTransactionCount({ address: account.address, blockTag: 'pending' }),
    protectPending(account),
  ]);
  const inflight = protect > latest || pending > latest;
  console.log(
    `${label} ${account.address}: L1 latest=${latest} L1 pending=${pending} Protect pending=${protect}` +
      (inflight ? '  IN FLIGHT' : '  clear'),
  );
}

const md = readFileSync('/tmp/mainnet-job-race-lifecycle.md', 'utf8');
const hashes = [...new Set([...md.matchAll(/hash: `(0x[0-9a-f]{64})`/g)].map(m => m[1]))];

await nonceRow('account1', acc1);
await nonceRow('account2', acc2);

const inflightStatuses = new Set(['PENDING', 'SENT', 'UNKNOWN']);
let stillOpen = 0;
for (const hash of hashes) {
  const response = await fetch(`https://protect.flashbots.net/tx/${hash}`);
  const text = await response.text();
  let status = 'parse-error';
  try {
    status = JSON.parse(text).status ?? 'missing-status';
  } catch {
    status = `http-${response.status}`;
  }
  if (inflightStatuses.has(status)) {
    stillOpen += 1;
    console.log(`  open ${status} ${hash}`);
  }
}
console.log(`Protect status: ${hashes.length} hashes from last lifecycle, ${stillOpen} still PENDING/SENT/UNKNOWN`);
console.log(`head ${await publicClient.getBlockNumber()}`);
