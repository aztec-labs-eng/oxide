import { createEthereumChain } from '@aztec/ethereum/chain';

import { deployerAccount } from '@oxide/deploy-lib/deployer_account.js';
import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { TestERC20Abi } from '@oxide/l1-contracts';

import { type Address, createPublicClient, createWalletClient, formatUnits, http } from 'viem';

import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';

/** Whole tokens each subsidy manager is topped up to (scaled by the token's live decimals). */
const TARGET_TOKENS = 10_000n;

/**
 * Mint the test token to the version's subsidy managers so they can pay out. Both managers settle
 * subsidies from their token balance: the DepositSubsidyManager tops up sweep rewards, the
 * WithdrawalSubsidyManager pays withdrawal + prover batch profits. Tops each up to
 * {@link TARGET_TOKENS} whole tokens, so re-runs are no-ops once funded. Test envs only — the
 * profile excludes this step where the underlying is a seeded real ERC20 nobody can mint.
 *
 * The FPCFunder is funded by `oxide env fund-fpc`, not here: its swap needs a running relayer, which
 * is a different deployable, and a step of the protocol unit must not block on one.
 *
 *   --env dev --version v4 [--plan]
 */
export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const plan = opts?.plan ?? process.argv.includes('--plan');

  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
  }
  if (profileFor(env).l1Token !== 'deploy-test') {
    throw new Error(`fund-subsidies: '${env}' binds a seeded ERC20 the deployer cannot mint — fund by hand.`);
  }
  const state = VersionState.forEnv(env, version);

  const [token, depositSubsidyManager, withdrawalSubsidyManager, chainId, l1RpcUrl] = await Promise.all([
    state.token(),
    state.getDepositSubsidyManager(),
    state.getWithdrawalSubsidyManager(),
    state.chainId(),
    state.l1RpcUrl(),
  ]);
  if (!depositSubsidyManager || !withdrawalSubsidyManager) {
    throw new Error(`no subsidy managers for '${version}' — run the portal-contracts step first.`);
  }

  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl) });

  const decimals = await publicClient.readContract({
    address: token as Address,
    abi: TestERC20Abi,
    functionName: 'decimals',
  });
  const target = TARGET_TOKENS * 10n ** BigInt(decimals);

  const recipients: [string, Address][] = [
    ['DepositSubsidyManager', depositSubsidyManager as Address],
    ['WithdrawalSubsidyManager', withdrawalSubsidyManager as Address],
  ];
  const shortfalls: [string, Address, bigint][] = [];
  for (const [label, address] of recipients) {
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
  if (plan) {
    for (const [label, address, amount] of shortfalls) {
      console.log(`--plan: would mint ${formatUnits(amount, decimals)} tokens to the ${label} (${address}).`);
    }
    return;
  }

  if (shortfalls.length === 0) {
    return;
  }
  const deployer = await deployerAccount(state);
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

/** The managers come from portal-contracts; the token has to be one the deploy can mint. */
export function preconditions(opts: StepOpts): Precondition[] {
  const state = VersionState.forEnv(opts.env, opts.version!);
  return [
    {
      name: 'mintable-token',
      check: () =>
        Promise.resolve(
          profileFor(opts.env).l1Token === 'deploy-test'
            ? undefined
            : `'${opts.env}' binds a seeded ERC20 the deployer cannot mint — fund by hand.`,
        ),
    },
    {
      name: 'subsidy-managers-recorded',
      producedBy: 'portal-contracts',
      check: async () => {
        const [deposit, withdrawal] = await Promise.all([
          state.getDepositSubsidyManager(),
          state.getWithdrawalSubsidyManager(),
        ]);
        return deposit && withdrawal ? undefined : `no subsidy managers for '${opts.version}' — run portal-contracts.`;
      },
    },
  ];
}

runAsScript(import.meta.url, run);
