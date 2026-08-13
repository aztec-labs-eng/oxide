import { createEthereumChain } from '@aztec/ethereum/chain';

import { deployerAccount } from '@oxide/deploy-lib/deployer_account.js';
import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';

import {
  type Hex,
  type LocalAccount,
  createPublicClient,
  createWalletClient,
  formatEther,
  getAddress,
  http,
  parseAbi,
  parseEther,
} from 'viem';

import { runAsScript } from '../lib/entrypoint.js';

/**
 * Standalone (NOT a deploy step): tops up the Paymaster's EntryPoint deposit so it can sponsor
 * UserOps. Sends `EntryPoint.depositTo(paymaster)` with `--amount` ETH (default 0.05) from the deployment env
 * deployer key. Deposits accumulate, so re-run to add more; it prints the before/after balance.
 *
 *   node dest/deploy/fund_paymaster.js --deployment-env dev [--amount 0.1]
 */

const ENTRY_POINT_ABI = parseAbi([
  'function depositTo(address account) payable',
  'function balanceOf(address account) view returns (uint256)',
]);

export async function run(): Promise<void> {
  const deploymentEnv = parseDeploymentEnvFlag(process.argv);
  const state = DeploymentEnvState.forDeploymentEnv(deploymentEnv);
  const amountEth = parseStringFlag(process.argv, 'amount') ?? '0.05';
  const value = parseEther(amountEth);

  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no deployment-env contracts recorded — run the deployment-env contracts step first.');
  }
  const [chainId, l1RpcUrl] = await Promise.all([state.chainId(), state.l1RpcUrl()]);
  // Annotated because @oxide/deploy-lib only resolves once it is built; without it the account
  // degrades to `any` in an unbuilt tree and viem stops inferring it onto the wallet client.
  const funder: LocalAccount = await deployerAccount(state);

  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const wallet = createWalletClient({ account: funder, chain, transport: http(l1RpcUrl) });
  const entryPoint = getAddress(contracts.entryPoint);
  const paymaster = getAddress(contracts.paymaster);

  const before = (await publicClient.readContract({
    address: entryPoint,
    abi: ENTRY_POINT_ABI,
    functionName: 'balanceOf',
    args: [paymaster],
  })) as bigint;
  console.error(`Paymaster ${paymaster} EntryPoint deposit before: ${formatEther(before)} ETH`);

  const balance = await publicClient.getBalance({ address: funder.address });
  if (balance < value) {
    throw new Error(
      `funder ${funder.address} has ${formatEther(balance)} ETH on chain ${chainId}, needs ${amountEth}.`,
    );
  }

  console.error(
    `Depositing ${amountEth} ETH to EntryPoint ${entryPoint} for paymaster ${paymaster} from ${funder.address}...`,
  );
  const hash = await wallet.writeContract({
    address: entryPoint,
    abi: ENTRY_POINT_ABI,
    functionName: 'depositTo',
    args: [paymaster],
    value,
  });
  await publicClient.waitForTransactionReceipt({ hash });

  const after = (await publicClient.readContract({
    address: entryPoint,
    abi: ENTRY_POINT_ABI,
    functionName: 'balanceOf',
    args: [paymaster],
  })) as bigint;
  console.error(`Deposited (${hash}). Paymaster deposit now: ${formatEther(after)} ETH`);
}

runAsScript(import.meta.url, run);
