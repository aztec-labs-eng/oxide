/**
 * Deploys `MockJobRace` on mainnet from the funded EOA. Writes the address to /tmp/mainnet-job-race-address.
 *
 * Usage: yarn workspace @oxide/scripts experiments:mainnet-job-race-setup [rpc-url-file] [private-key-file]
 * Defaults to /tmp/infura-mainnet-url and /tmp/private-key-funded-mainnet. Reads both files at runtime and never
 * logs their contents — only the RPC host and addresses.
 */
import { MockJobRaceAbi, MockJobRaceBytecode } from '@oxide/l1-contracts';

import { readFileSync, writeFileSync } from 'node:fs';
import { type Hex, createPublicClient, createWalletClient, formatEther, http, parseGwei } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';

export const CONTRACT_ADDRESS_FILE = '/tmp/mainnet-job-race-address';

function redactSecrets(text: string, secrets: string[]): string {
  return secrets.reduce((redacted, secret) => (secret ? redacted.split(secret).join('<redacted>') : redacted), text);
}

async function run(rpcUrl: string, privateKey: Hex): Promise<void> {
  const deployer = privateKeyToAccount(privateKey);
  const publicClient = createPublicClient({ chain: mainnet, transport: http(rpcUrl) });
  const deployerClient = createWalletClient({ account: deployer, chain: mainnet, transport: http(rpcUrl) });

  console.log(`Deployer: ${deployer.address}`);
  console.log(`Read RPC host: ${new URL(rpcUrl).host}`);

  const balance = await publicClient.getBalance({ address: deployer.address });
  console.log(`Balance: ${formatEther(balance)} ETH`);
  if (balance === 0n) {
    throw new Error('account has no mainnet ETH; fund it before deploying');
  }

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
}

async function main(): Promise<void> {
  const rpcUrlFile = process.argv[2] ?? '/tmp/infura-mainnet-url';
  const privateKeyFile = process.argv[3] ?? '/tmp/private-key-funded-mainnet';
  const rpcUrl = readFileSync(rpcUrlFile, 'utf8').trim();
  const privateKey = readFileSync(privateKeyFile, 'utf8').trim() as Hex;
  const secrets = [rpcUrl, privateKey];

  try {
    await run(rpcUrl, privateKey);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecrets(message, secrets));
  }
}

main().catch(err => {
  console.error(`Setup failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
