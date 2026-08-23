import { AztecAddress } from '@aztec/aztec.js/addresses';
import { createEthereumChain } from '@aztec/ethereum/chain';

import { deployerAccount } from '@oxide/deploy-lib/deployer_account.js';
import { hydrateProcessEnvFor } from '@oxide/deploy-lib/env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import type { Env } from '@oxide/deploy-lib/state.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { ErrorsAbi, IFPCFunderAbi, OperationExecutorAbi, TestERC20Abi } from '@oxide/l1-contracts';

import { type Address, createPublicClient, createWalletClient, encodeFunctionData, formatUnits, http } from 'viem';

import { type FundedDeposit, waitForFPCDepositToBeClaimableAndClaim } from '../../lib/fpc_claims.js';
import { mirrorOperatorFromSsm } from '../../lib/operator_alias.js';

/** Whole tokens the FPCFunder is topped up to — small, since the uniswap testnet pools are not large. */
const FPC_FUNDER_TOKENS = 100n;
const SWAP_POLL_MS = 10_000;

/** Uniswap v4's `PoolNotInitialized()`. It is a core error, not one of ours, so it arrives as a bare selector. */
const POOL_NOT_INITIALIZED = '0x486aa307';

export interface FundFpcOpts {
  env: Env;
  version: string;
  plan?: boolean;
  /** How long to wait for a relayer to swap. 0 tops the funder up and returns. */
  waitMinutes: number;
  /** Stop after the swap and leave the L1→L2 deposit claimable. */
  noClaim?: boolean;
}

/**
 * Top the version's FPCFunder up, wait for a relayer to swap the balance into fee juice, and claim the
 * resulting deposit on L2 for the funder's beneficiary. This is the one join between the protocol and the
 * relayer, so it is a node of its own rather than a step of either unit.
 *
 * The swap is permissionless, but on a fresh environment our relayer is the only party running, so this
 * needs `oxide relayer apply` to have run for the same version. Every part of it repeats: a swapped funder
 * is empty again.
 */
export async function fundFpc(opts: FundFpcOpts): Promise<void> {
  const { env, version, plan, noClaim } = opts;
  const profile = profileFor(env);
  if (profile.l1Token !== 'deploy-test') {
    throw new Error(`fund-fpc: '${env}' binds a seeded ERC20 the deployer cannot mint — fund by hand.`);
  }
  if (!profile.requiresRelayer) {
    throw new Error(`fund-fpc: '${env}' runs no first-party relayer, so nothing would perform the swap.`);
  }
  const state = VersionState.forEnv(env, version);

  const [token, fpcFunder, executor, chainId, l1RpcUrl] = await Promise.all([
    state.token(),
    state.getFpcFunder(),
    state.getOperationExecutor(),
    state.chainId(),
    state.l1RpcUrl(),
  ]);
  if (!fpcFunder || !executor) {
    throw new Error(`no FPC funder / operation executor for '${version}' — run the portal-contracts step first.`);
  }

  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl) });
  // Funded logs from here on prove the swap + deposit this run pays for (or one still in flight).
  const startBlock = await publicClient.getBlockNumber();

  const decimals = await publicClient.readContract({
    address: token as Address,
    abi: TestERC20Abi,
    functionName: 'decimals',
  });
  const target = FPC_FUNDER_TOKENS * 10n ** BigInt(decimals);
  const balance = await publicClient.readContract({
    address: token as Address,
    abi: TestERC20Abi,
    functionName: 'balanceOf',
    args: [fpcFunder as Address],
  });

  await reportSwapability(publicClient, fpcFunder as Address, executor as Address, decimals, env, version);

  if (plan) {
    if (balance < target) {
      const amount = target - balance;
      console.log(`--plan: would mint ${formatUnits(amount, decimals)} tokens to the FPCFunder (${fpcFunder}).`);
    } else {
      console.log(`--plan: FPCFunder already holds ${formatUnits(balance, decimals)} tokens.`);
    }
    console.log(
      opts.waitMinutes === 0
        ? '--plan: would not wait for the swap.'
        : `--plan: would wait up to ${opts.waitMinutes}m for a relayer to swap, then ` +
            (noClaim ? 'stop.' : 'claim the deposit on L2 for the beneficiary.'),
    );
    return;
  }

  if (balance < target) {
    const amount = target - balance;
    const deployer = await deployerAccount(state);
    const wallet = createWalletClient({ account: deployer, chain, transport: http(l1RpcUrl) });
    console.error(`Minting ${formatUnits(amount, decimals)} tokens to the FPCFunder (${fpcFunder})...`);
    const call = {
      address: token as Address,
      abi: TestERC20Abi,
      functionName: 'mint',
      args: [fpcFunder as Address, amount],
    } as const;
    const gas = await publicClient.estimateContractGas({ ...call, account: deployer });
    const hash = await wallet.writeContract({ ...call, gas: (gas * 3n) / 2n });
    await publicClient.waitForTransactionReceipt({ hash });
  } else {
    console.log(`FPCFunder ${fpcFunder} already holds ${formatUnits(balance, decimals)} tokens; skipping the mint.`);
  }

  if (opts.waitMinutes === 0) {
    console.error(`FPCFunder funded for '${version}'. Not waiting for the swap.`);
    return;
  }

  const deposit = await waitForFpcSwap(publicClient, fpcFunder as Address, startBlock, opts.waitMinutes);

  if (noClaim) {
    console.error(`--no-claim: the deposit at leaf ${deposit.index} stays claimable.`);
    return;
  }

  // Claim the deposit on L2 for the funder's beneficiary; the version's operator account sends the claim.
  const l2Beneficiary = AztecAddress.fromStringUnsafe(
    await publicClient.readContract({
      address: fpcFunder as Address,
      abi: IFPCFunderAbi,
      functionName: 'L2_BENEFICIARY',
    }),
  );
  await hydrateProcessEnvFor(env, version);
  const operatorAlias = await mirrorOperatorFromSsm(env, version);
  const ctx = await setupContext({ aliases: [operatorAlias] });
  await waitForFPCDepositToBeClaimableAndClaim(
    ctx.node,
    ctx.wallet,
    ctx.accounts[operatorAlias].address,
    l2Beneficiary,
    deposit,
  );
  console.error(`FPC beneficiary ${l2Beneficiary.toString()} funded with fee juice for '${version}'.`);
}

/**
 * Simulate the swap the relayer performs and say what it would do. `PoolNotInitialized()` is fatal — the
 * funder routes through the per-environment Uniswap v4 pool `env:uniswap-pool` owns — while any
 * other revert is the funder's idle state, which the bounty ramp resolves by waiting.
 */
async function reportSwapability(
  publicClient: ReturnType<typeof createPublicClient>,
  fpcFunder: Address,
  executor: Address,
  decimals: number,
  env: Env,
  version: string,
): Promise<void> {
  const inputToken = await publicClient.readContract({
    address: fpcFunder,
    abi: IFPCFunderAbi,
    functionName: 'inputToken',
  });
  try {
    const { result } = await publicClient.simulateContract({
      abi: [...OperationExecutorAbi, ...ErrorsAbi],
      address: executor,
      functionName: 'execute',
      args: [
        fpcFunder,
        encodeFunctionData({ abi: IFPCFunderAbi, functionName: 'swapAndDepositAsFeeJuice' }),
        inputToken,
        0n,
      ],
    });
    console.error(`Swap simulates clean; the caller bounty quotes ${formatUnits(result as bigint, decimals)} tokens.`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes(POOL_NOT_INITIALIZED)) {
      throw new Error(
        `fund-fpc: the swap reverts with PoolNotInitialized(). FPCFunderTestnet routes ${inputToken} through a ` +
          `Uniswap v4 pool that must be initialized once for this token/fee-asset pair. Run ` +
          `'oxide env uniswap-pool --env ${env} --version ${version}' before funding it.`,
      );
    }
    // Below the fundable minimum the simulation reverts, which is what the relayer sees while it defers.
    console.error(`Swap does not simulate yet (${message.split('\n')[0]}). The bounty ramps over 24h from deploy.`);
  }
}

/** Poll the funder's `Funded` logs from `fromBlock` — positive proof of the swap + fee juice deposit, with the
 *  L1→L2 message key and inbox leaf index that locate the deposit. */
async function waitForFpcSwap(
  publicClient: ReturnType<typeof createPublicClient>,
  fpcFunder: Address,
  fromBlock: bigint,
  waitMinutes: number,
): Promise<FundedDeposit> {
  console.error(`Waiting up to ${waitMinutes}m for a relayer to swap the FPCFunder balance into fee juice...`);
  const deadline = Date.now() + waitMinutes * 60_000;
  while (Date.now() < deadline) {
    const logs = await publicClient.getContractEvents({
      address: fpcFunder,
      abi: IFPCFunderAbi,
      eventName: 'Funded',
      fromBlock,
    });
    if (logs.length > 0) {
      const { feeAssetAmount, bounty, key, index } = logs[0].args;
      if (feeAssetAmount === undefined || key === undefined || index === undefined) {
        throw new Error(`Funded log ${logs[0].transactionHash} is missing args.`);
      }
      console.error(
        `FPCFunder deposited ${formatUnits(feeAssetAmount, 18)} fee juice for the beneficiary ` +
          `(message key ${key}, leaf index ${index}, bounty ${formatUnits(bounty ?? 0n, 18)}).`,
      );
      return { feeAssetAmount, key, index };
    }
    await new Promise(resolve => setTimeout(resolve, SWAP_POLL_MS));
  }
  throw new Error(
    `no Funded event from the FPCFunder after ${waitMinutes} minutes. Check that a relayer is running in ` +
      `fpc-funding mode for this version, and that the bounty covers its gas — the ramp runs over 24h.`,
  );
}
