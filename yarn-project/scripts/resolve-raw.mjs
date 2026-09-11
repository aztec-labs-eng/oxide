// Hit the CCIP gateway directly, skipping the on-chain OffchainLookup round trip: build the
// `resolve(dnsName, addr(node))` calldata locally and GET `<base>/{sender}/{data}.json`.
//
//   node yarn-project/scripts/resolve-raw.mjs <name> [--url <gateway base>] [--sender 0x…]
//
// Falls back to RESOLVER_GATEWAY_URL and SIPA_RESOLVER_ADDRESS from the environment.
import { encodeFunctionData, parseAbi, toHex } from 'viem';
import { namehash, packetToBytes } from 'viem/ens';

const RESOLVE_ABI = parseAbi(['function resolve(bytes name, bytes data) view returns (bytes)']);
const ADDR_ABI = parseAbi(['function addr(bytes32 node) view returns (address)']);

function flag(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

const name = process.argv[2];
const base = (flag('url') ?? process.env.RESOLVER_GATEWAY_URL ?? '').replace(/\/+$/, '');
const sender = flag('sender') ?? process.env.SIPA_RESOLVER_ADDRESS;

if (!name || name.startsWith('--') || !base || !sender) {
  console.error('usage: node resolve-raw.mjs <name> [--url <gateway base>] [--sender 0x…]');
  process.exit(1);
}

const node = namehash(name);
const data = encodeFunctionData({
  abi: RESOLVE_ABI,
  functionName: 'resolve',
  args: [toHex(packetToBytes(name)), encodeFunctionData({ abi: ADDR_ABI, functionName: 'addr', args: [node] })],
});

const url = `${base}/${sender}/${data}.json`;
console.log(`name   ${name}`);
console.log(`node   ${node}`);
console.log(`GET    ${url}`);

const startedAt = performance.now();
let res;
try {
  res = await fetch(url);
} catch (err) {
  console.error(`request failed: ${err.cause?.message ?? err.message}`);
  process.exit(1);
}
const elapsed = (performance.now() - startedAt).toFixed(0);
const body = await res.text();
console.log(`status ${res.status} in ${elapsed}ms`);

let parsed;
try {
  parsed = JSON.parse(body);
} catch {
  console.log(body);
  process.exit(res.ok ? 0 : 1);
}

if (parsed.data) {
  console.log(`data   ${parsed.data}`);
  console.log(`bytes  ${(parsed.data.length - 2) / 2}`);
} else {
  console.log(`error  ${parsed.message ?? body}`);
}
process.exit(res.ok ? 0 : 1);
