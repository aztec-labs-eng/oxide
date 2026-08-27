/**
 * One-off setup for the Sepolia job-race experiment: deploys `MockJobRace` (the first-caller-wins fixture) from
 * the primary funded EOA, then funds a second EOA so both accounts can race calls at it. Run once; the deployed
 * address is printed and written to /tmp/sepolia-job-race-address for `sepolia_job_race_probe.ts` to read.
 *
 * Usage: yarn workspace @oxide/scripts experiments:sepolia-job-race-setup [rpc-url-file] [key1-file] [key2-file] [fundEth]
 * Defaults to /tmp/infura-sepolia-url, /tmp/private-key-funded-sepolia, /tmp/private-key-funded-sepolia-2, and
 * 0.02 ETH. Reads all files at runtime and never logs their contents — only addresses, which are not secret.
 */
import { writeFileSync, readFileSync } from 'node:fs';

import { MockJobRaceAbi, MockJobRaceBytecode } from '@oxide/l1-contracts';

import { type Hex, createPublicClient, createWalletClient, formatEther, http, parseEther, parseGwei } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';

/** The second account the user asked to fund; a sanity check that the key file matches, not a hard requirement. */
const EXPECTED_ACCOUNT_2 = '0x49444dEDEa67F32E18DF443e7a1e5DDC35DBc9D3';
export const CONTRACT_ADDRESS_FILE = '/tmp/sepolia-job-race-address';

function redactSecrets(text: string, secrets: string[]): string {
  return secrets.reduce((redacted, secret) => (secret ? redacted.split(secret).join('<redacted>') : redacted), text);
}

async function run(rpcUrl: string, key1: Hex, key2: Hex, fundEth: string): Promise<void> {
  const deployer = privateKeyToAccount(key1);
  const account2 = privateKeyToAccount(key2);

  console.log(`Deployer (account 1): ${deployer.address}`);
  console.log(`Account 2: ${account2.address}`);
  if (account2.address.toLowerCase() !== EXPECTED_ACCOUNT_2.toLowerCase()) {
    throw new Error(`account 2 key resolves to ${account2.address}, expected ${EXPECTED_ACCOUNT_2}`);
  }

  const publicClient = createPublicClient({ chain: sepolia, transport: http(rpcUrl) });
  const deployerClient = createWalletClient({ account: deployer, chain: sepolia, transport: http(rpcUrl) });

  const fees = await publicClient.estimateFeesPerGas();
  const maxPriorityFeePerGas = fees.maxPriorityFeePerGas > 0n ? fees.maxPriorityFeePerGas : parseGwei('1');
  const maxFeePerGas = fees.maxFeePerGas > maxPriorityFeePerGas ? fees.maxFeePerGas : maxPriorityFeePerGas * 2n;

  console.log('\nDeploying MockJobRace...');
  const deployHash = await deployerClient.deployContract({
    abi: MockJobRaceAbi,
    bytecode: MockJobRaceBytecode,
    args: [],
    maxFeePerGas,
    maxPriorityFeePerGas,
  });
  const deployReceipt = await publicClient.waitForTransactionReceipt({ hash: deployHash });
  const contractAddress = deployReceipt.contractAddress;
  if (!contractAddress) {
    throw new Error(`deploy tx ${deployHash} produced no contract address`);
  }
  console.log(`  MockJobRace deployed at ${contractAddress} (tx ${deployHash}, block ${deployReceipt.blockNumber})`);
  writeFileSync(CONTRACT_ADDRESS_FILE, contractAddress);
  console.log(`  Wrote address to ${CONTRACT_ADDRESS_FILE}`);

  const account2Balance = await publicClient.getBalance({ address: account2.address });
  console.log(`\nAccount 2 current balance: ${formatEther(account2Balance)} ETH`);
  const fundWei = parseEther(fundEth);
  if (account2Balance >= fundWei) {
    console.log(`Already has >= ${fundEth} ETH; skipping funding transfer.`);
    return;
  }

  console.log(`Funding account 2 with ${fundEth} ETH...`);
  const fundHash = await deployerClient.sendTransaction({
    account: deployer,
    to: account2.address,
    value: fundWei,
    maxFeePerGas,
    maxPriorityFeePerGas,
    gas: 21_000n,
  });
  const fundReceipt = await publicClient.waitForTransactionReceipt({ hash: fundHash });
  console.log(`  Funded (tx ${fundHash}, block ${fundReceipt.blockNumber})`);
  console.log(`  Account 2 new balance: ${formatEther(await publicClient.getBalance({ address: account2.address }))} ETH`);
}

async function main(): Promise<void> {
  const rpcUrlFile = process.argv[2] ?? '/tmp/infura-sepolia-url';
  const key1File = process.argv[3] ?? '/tmp/private-key-funded-sepolia';
  const key2File = process.argv[4] ?? '/tmp/private-key-funded-sepolia-2';
  const fundEth = process.argv[5] ?? '0.02';
  const rpcUrl = readFileSync(rpcUrlFile, 'utf8').trim();
  const key1 = readFileSync(key1File, 'utf8').trim() as Hex;
  const key2 = readFileSync(key2File, 'utf8').trim() as Hex;
  const secrets = [rpcUrl, key1, key2];

  try {
    await run(rpcUrl, key1, key2, fundEth);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecrets(message, secrets));
  }
}

main().catch(err => {
  console.error(`Setup failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
