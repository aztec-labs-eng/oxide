import { createEthereumChain } from '@aztec/ethereum/chain';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { TestERC20Abi } from '@oxide/l1-contracts';

import { type Address, type Hex, createPublicClient, createWalletClient, formatUnits, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';

/** Whole tokens each subsidy manager is topped up to (scaled by the token's live decimals). */
const TARGET_TOKENS = 10_000n;

/**
 * Mint the test token to the version's subsidy managers so they can pay out. Both managers settle
 * subsidies from their token balance: the DepositSubsidyManager tops up sweep rewards, the
 * WithdrawalSubsidyManager pays withdrawal + prover batch profits. Tops each up to
 * {@link TARGET_TOKENS} whole tokens, so re-runs are no-ops once funded. Test deployment envs only — the
 * profile excludes this step where the underlying is a seeded real ERC20 nobody can mint.
 *
 *   --deployment-env dev --version v4 [--plan]
 */
export async function run(opts?: StepOpts): Promise<void> {
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const plan = opts?.plan ?? process.argv.includes('--plan');

  if (!version) {
    throw new Error(
      `--deployment-env ${deploymentEnv} requires --version <v> (per-version SSM scope, e.g. --version v4).`,
    );
  }
  if (profileFor(deploymentEnv).l1Token !== 'deploy-test') {
    throw new Error(
      `08-fund-subsidies: '${deploymentEnv}' binds a seeded ERC20 the deployer cannot mint — fund by hand.`,
    );
  }
  const state = VersionState.forDeploymentEnv(deploymentEnv, version);

  const [token, depositSubsidyManager, withdrawalSubsidyManager, fpcFunder, chainId, l1RpcUrl] = await Promise.all([
    state.token(),
    state.getDepositSubsidyManager(),
    state.getWithdrawalSubsidyManager(),
    state.getFPCFunder(),
    state.chainId(),
    state.l1RpcUrl(),
  ]);
  if (!depositSubsidyManager || !withdrawalSubsidyManager) {
    throw new Error(`no subsidy managers for '${version}' — run the 01-l1 step first.`);
  }

  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl) });

  const decimals = await publicClient.readContract({
    address: token as Address,
    abi: TestERC20Abi,
    functionName: 'decimals',
  });
  const target = TARGET_TOKENS * 10n ** BigInt(decimals);

  const managers: [string, Address][] = [
    ['DepositSubsidyManager', depositSubsidyManager as Address],
    ['WithdrawalSubsidyManager', withdrawalSubsidyManager as Address],
  ];
  // The FPCFunder is report-only: it is user-fee funded by design and is never topped up by Labs (the legal
  // constraint behind the FPC funding mechanism). Its balance is printed for visibility, not funded.
  if (fpcFunder) {
    const funderBalance = await publicClient.readContract({
      address: token as Address,
      abi: TestERC20Abi,
      functionName: 'balanceOf',
      args: [fpcFunder as Address],
    });
    console.log(
      `FPCFunder ${fpcFunder} holds ${formatUnits(funderBalance, decimals)} tokens (report-only; never funded).`,
    );
  }
  const shortfalls: [string, Address, bigint][] = [];
  for (const [label, address] of managers) {
    const balance = await publicClient.readContract({
      address: token as Address,
      abi: TestERC20Abi,
      functionName: 'balanceOf',
      args: [address],
    });
    if (balance >= target) {
      console.log(`${label} ${address} already holds ${formatUnits(balance, decimals)} tokens; skipping.`);
    } else {
      shortfalls.push([label, address, target - balance]);
    }
  }
  if (shortfalls.length === 0) {
    return;
  }
  if (plan) {
    for (const [label, address, amount] of shortfalls) {
      console.log(`--plan: would mint ${formatUnits(amount, decimals)} tokens to the ${label} (${address}).`);
    }
    return;
  }

  const deployer = privateKeyToAccount((await state.deployerKey()) as Hex);
  const wallet = createWalletClient({ account: deployer, chain, transport: http(l1RpcUrl) });
  for (const [label, address, amount] of shortfalls) {
    console.error(`Minting ${formatUnits(amount, decimals)} tokens to the ${label} (${address})...`);
    // Pad the gas estimate 50%: the first mint to a manager grows a new balance slot (cold SSTORE),
    // which some RPCs' eth_estimateGas comes up short on. The pad is refunded if unused.
    const call = {
      address: token as Address,
      abi: TestERC20Abi,
      functionName: 'mint',
      args: [address, amount],
    } as const;
    const gas = await publicClient.estimateContractGas({ ...call, account: deployer });
    const hash = await wallet.writeContract({ ...call, gas: (gas * 3n) / 2n });
    await publicClient.waitForTransactionReceipt({ hash });
  }
  console.error(`Subsidy managers funded for '${version}'.`);
}

runAsScript(import.meta.url, run);
