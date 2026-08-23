import { createEthereumChain } from '@aztec/ethereum/chain';

import { deployerAccount } from '@oxide/deploy-lib/deployer_account.js';
import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { ResolverState } from '@oxide/deploy-lib/resolver_state.js';

import {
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

const ENTRY_POINT_ABI = parseAbi([
  'function depositTo(address account) payable',
  'function balanceOf(address account) view returns (uint256)',
]);

export async function run(): Promise<void> {
  const env = parseEnvFlag(process.argv);
  const state = ResolverState.forEnv(env);
  const amountEth = parseStringFlag(process.argv, 'amount') ?? '0.05';
  const value = parseEther(amountEth);

  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no env contracts recorded — run the env contracts step first.');
  }
  const [chainId, l1RpcUrl] = await Promise.all([state.chainId(), state.l1RpcUrl()]);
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
