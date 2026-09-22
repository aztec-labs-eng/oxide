import { createEthereumChain } from '@aztec/ethereum/chain';

import * as env from '@oxide/deploy-lib/env.js';
import { decodeOffchainLookup, encodeCcipCallback, encodeResolve, readResolver } from '@oxide/l1-contracts';

import 'dotenv/config';
import {
  BaseError,
  type Hex,
  createPublicClient,
  decodeAbiParameters,
  encodeFunctionData,
  http,
  parseAbi,
  parseAbiParameters,
  toHex,
} from 'viem';
import { namehash, packetToBytes } from 'viem/ens';
import { ccipRequest } from 'viem/utils';

/**
 * The SIPA v2 provider probe (design open question 6): measures whether hosted RPC providers execute the
 * ~10.3 M gas `resolveWithProof` eth_call that every v2 sender runs. It performs the EIP-3668 flow ONCE
 * (one resolve + one gateway request, so one nonce), then replays the identical callback eth_call against
 * every candidate provider and reports latency, `eth_estimateGas`, and the decoded SIPA. Run it against
 * the providers the target wallets use BEFORE any cutover; a provider whose eth_call cap is below the
 * callback cost fails here exactly as it would fail those wallets.
 *
 * Usage: ops:probe-resolver-gas <name> <rpc-url> [<rpc-url> ...]     e.g. alice.oxidedev.eth
 * Env: ETHEREUM_HOST (the reference provider that serves the initial resolve), L1_CHAIN_ID,
 *      NAME_REGISTRY_ADDRESS.
 */
async function main() {
  const [name, ...rpcUrls] = process.argv.slice(2);
  if (!name || rpcUrls.length === 0) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:probe-resolver-gas <name> <rpc-url> [<rpc-url> ...]');
  }

  const chain = createEthereumChain([env.ethereumHost()], Number(env.requireEnv('L1_CHAIN_ID'))).chainInfo;
  const reference = createPublicClient({ chain, transport: http(env.ethereumHost()), ccipRead: false });

  // Phase 1: one real resolve up to the OffchainLookup revert, one gateway request. Every provider below then
  // replays the exact same callback bytes, so only the provider varies.
  const module = await readResolver(reference, env.nameRegistryAddress());
  const addrData = encodeFunctionData({
    abi: parseAbi(['function addr(bytes32 node) view returns (address)']),
    functionName: 'addr',
    args: [namehash(name)],
  });
  console.log(`Resolving ${name} on module ${module} via ${env.ethereumHost()}...`);
  let revertData: Hex;
  try {
    await reference.call({ to: module, data: encodeResolve(toHex(packetToBytes(name)), addrData) });
    throw new Error('resolve() returned instead of reverting with OffchainLookup — is the module a CCIP resolver?');
  } catch (err) {
    revertData = revertDataFrom(err);
  }
  const lookup = decodeOffchainLookup(revertData);
  const response = await ccipRequest({ data: lookup.callData, sender: lookup.sender, urls: lookup.urls });
  const callbackData = encodeCcipCallback(lookup, response);
  console.log(`Gateway answered (${(response.length - 2) / 2} bytes); replaying resolveWithProof per provider.\n`);

  // Phase 2: the same callback eth_call on every candidate.
  let failures = 0;
  const sipas = new Set<string>();
  for (const rpcUrl of rpcUrls) {
    const client = createPublicClient({ chain, transport: http(rpcUrl), ccipRead: false });
    let line = rpcUrl;
    try {
      const startedAt = Date.now();
      const { data } = await client.call({ to: lookup.sender, data: callbackData });
      const elapsedMs = Date.now() - startedAt;
      const [inner] = decodeAbiParameters(parseAbiParameters('bytes'), data!);
      const [sipa] = decodeAbiParameters(parseAbiParameters('address'), inner);
      sipas.add(sipa.toLowerCase());
      line += `  OK ${elapsedMs} ms  SIPA=${sipa}`;
      // The gas number the call actually costs; some providers cap estimateGas separately from eth_call, so a
      // failure here alone is informational.
      try {
        line += `  eth_estimateGas=${await client.estimateGas({ to: lookup.sender, data: callbackData })}`;
      } catch {
        line += '  eth_estimateGas=REFUSED';
      }
    } catch (err) {
      failures += 1;
      line += `  FAILED: ${err instanceof BaseError ? err.shortMessage : String(err)}`;
    }
    console.log(line);
  }

  if (sipas.size > 1) {
    throw new Error(`providers decoded different SIPAs: ${[...sipas].join(', ')}`);
  }
  if (failures > 0) {
    throw new Error(`${failures}/${rpcUrls.length} providers did not execute the resolveWithProof eth_call.`);
  }
  console.log(`\nAll ${rpcUrls.length} providers executed the callback.`);
}

/** The raw revert bytes out of a viem call error (the OffchainLookup payload). */
function revertDataFrom(err: unknown): Hex {
  const withData =
    err instanceof BaseError
      ? (err.walk(e => {
          const data = (e as { data?: unknown }).data;
          return typeof data === 'string' && data.startsWith('0x') && data.length > 10;
        }) as { data: Hex } | null)
      : null;
  if (!withData) {
    throw new Error(`resolve() failed without revert data: ${err instanceof Error ? err.message : String(err)}`);
  }
  return withData.data;
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
