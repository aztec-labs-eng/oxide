/**
 * One-off mainnet sanity check for the plain Flashbots Protect path this experiment depends on, run under the
 * relayer's own submission settings (`l1_submission_rpc.ts`): fast mode, `blockRange=5`. Submits an EIP-1559
 * transfer, then submits the documented self-transaction cancellation shape at the same nonce, and observes
 * whether the status API and the chain agree that the original never lands. A single funded EOA is enough for
 * this; it does not deploy a contract or drive the nonce-gap scenarios, and only answers "does basic
 * submit/cancel work as documented, on mainnet, right now" — this is real ETH and real gas, unlike the Sepolia
 * probe this is copied from.
 *
 * Usage: yarn workspace @oxide/scripts experiments:mainnet-protect-probe [rpc-url-file] [private-key-file] [blockRange]
 * Defaults to /tmp/infura-mainnet-url, /tmp/private-key-funded-mainnet, and blockRange=5 (the relayer's
 * `DEFAULT_FLASHBOTS_BLOCK_RANGE`). Reads both files at runtime and never logs their contents — only the RPC
 * host and the account address, which are not secret.
 */
import { readFileSync } from 'node:fs';
import { type Hex, createPublicClient, createWalletClient, formatEther, http, parseGwei } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';

/** A well-known burn address, so the probe's "real" transaction is unambiguously not the cancellation shape. */
const BURN_ADDRESS = '0x000000000000000000000000000000000000dEaD';
const STATUS_URL = 'https://protect.flashbots.net/tx/';
const POLL_INTERVAL_MS = 3_000;
const POLL_ATTEMPTS = 20;

/** Strips every secret in `secrets` out of `text`, so a thrown error (which may echo a request URL) stays safe to print. */
function redactSecrets(text: string, secrets: string[]): string {
  return secrets.reduce((redacted, secret) => (secret ? redacted.split(secret).join('<redacted>') : redacted), text);
}

async function fetchStatus(hash: Hex): Promise<{ status: string } & Record<string, unknown>> {
  const response = await fetch(`${STATUS_URL}${hash}`);
  return response.json() as Promise<{ status: string } & Record<string, unknown>>;
}

/** Polls until the status leaves `PENDING` (or attempts run out) and reports how long that took. */
async function pollUntilResolved(hash: Hex, sinceMs: number): Promise<void> {
  for (let attempt = 1; attempt <= POLL_ATTEMPTS; attempt++) {
    const status = await fetchStatus(hash);
    const elapsedMs = Date.now() - sinceMs;
    console.log(`  poll ${attempt}/${POLL_ATTEMPTS} (+${elapsedMs}ms): ${JSON.stringify(status)}`);
    if (status.status !== 'PENDING') {
      console.log(`  -> left PENDING after ${elapsedMs}ms (status: ${status.status})`);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  console.log(`  -> still PENDING after ${POLL_ATTEMPTS} polls`);
}

async function run(rpcUrl: string, privateKey: Hex, blockRange: number): Promise<void> {
  const account = privateKeyToAccount(privateKey);
  const submissionUrl = `https://rpc.flashbots.net/fast?blockRange=${blockRange}&originId=oxide_nonce_gap_probe`;

  console.log(`Account: ${account.address}`);
  console.log(`Read RPC host: ${new URL(rpcUrl).host}`);
  console.log(`blockRange: ${blockRange}`);

  const publicClient = createPublicClient({ chain: mainnet, transport: http(rpcUrl) });
  const submissionClient = createWalletClient({ account, chain: mainnet, transport: http(submissionUrl) });

  const balance = await publicClient.getBalance({ address: account.address });
  console.log(`Balance: ${formatEther(balance)} ETH`);
  if (balance === 0n) {
    throw new Error('account has no mainnet ETH; fund it before running this probe');
  }

  const nonce = await publicClient.getTransactionCount({ address: account.address, blockTag: 'pending' });
  const fees = await publicClient.estimateFeesPerGas();
  const maxPriorityFeePerGas = fees.maxPriorityFeePerGas > 0n ? fees.maxPriorityFeePerGas : parseGwei('1');
  const maxFeePerGas = fees.maxFeePerGas > maxPriorityFeePerGas ? fees.maxFeePerGas : maxPriorityFeePerGas * 2n;
  const estimatedCost = maxFeePerGas * 21_000n * 2n;
  console.log(`Nonce: ${nonce}, maxFeePerGas: ${maxFeePerGas}, maxPriorityFeePerGas: ${maxPriorityFeePerGas}`);
  console.log(`Worst-case gas cost for both transactions: ${formatEther(estimatedCost)} ETH`);

  console.log(`\nSubmitting a 1-wei transfer to the burn address ${BURN_ADDRESS} through Protect fast mode...`);
  const txHash = await submissionClient.sendTransaction({
    account,
    to: BURN_ADDRESS,
    value: 1n,
    nonce,
    maxFeePerGas,
    maxPriorityFeePerGas,
    gas: 21_000n,
  });
  console.log(`Submitted: ${txHash}`);

  console.log('\nImmediately submitting the self-transaction cancellation shape at the same nonce...');
  const cancelCarrierHash = await submissionClient.sendTransaction({
    account,
    to: account.address,
    value: 0n,
    data: '0x',
    nonce,
    maxFeePerGas,
    maxPriorityFeePerGas,
    gas: 21_000n,
  });
  const cancelSubmittedAt = Date.now();
  console.log(`Cancellation carrier hash (should never be mined per Flashbots docs): ${cancelCarrierHash}`);

  console.log(`\nPolling status of ${txHash} every ${POLL_INTERVAL_MS}ms, timed from the cancellation submission...`);
  await pollUntilResolved(txHash, cancelSubmittedAt);

  const finalNonce = await publicClient.getTransactionCount({ address: account.address, blockTag: 'latest' });
  const receipt = await publicClient.getTransactionReceipt({ hash: txHash }).catch(() => undefined);
  console.log(`\nFinal on-chain nonce: ${finalNonce} (started at ${nonce})`);
  console.log(
    receipt
      ? `Original transaction WAS mined in block ${receipt.blockNumber} (cancellation did not prevent inclusion).`
      : 'Original transaction was NOT mined (cancellation appears to have worked, or it is still pending).',
  );
  console.log(finalNonce > nonce ? 'Nonce advanced past the cancelled slot.' : 'Nonce is still open at that slot.');
}

/**
 * Reads the RPC URL and private key once, at the top, so every error path below has them in scope to redact —
 * a failed request can otherwise echo the full URL (Infura embeds the project id in the path) or other details.
 */
async function main(): Promise<void> {
  const rpcUrlFile = process.argv[2] ?? '/tmp/infura-mainnet-url';
  const privateKeyFile = process.argv[3] ?? '/tmp/private-key-funded-mainnet';
  const blockRange = process.argv[4] ? Number(process.argv[4]) : 5;
  const rpcUrl = readFileSync(rpcUrlFile, 'utf8').trim();
  const privateKey = readFileSync(privateKeyFile, 'utf8').trim() as Hex;
  const secrets = [rpcUrl, privateKey];

  try {
    await run(rpcUrl, privateKey, blockRange);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecrets(message, secrets));
  }
}

main().catch(err => {
  console.error(`Probe failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
