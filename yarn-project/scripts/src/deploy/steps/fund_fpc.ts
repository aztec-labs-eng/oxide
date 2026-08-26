import { AztecAddress } from '@aztec/aztec.js/addresses';
import { createEthereumChain } from '@aztec/ethereum/chain';

import { deployerAccount } from '@oxide/deploy-lib/deployer_account.js';
import { hydrateProcessEnvFor } from '@oxide/deploy-lib/env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import type { Env } from '@oxide/deploy-lib/state.js';
import { ProtocolVersionState } from '@oxide/deploy-lib/state.js';
import { ErrorsAbi, IFPCFunderAbi, OperationExecutorAbi, TestERC20Abi } from '@oxide/l1-contracts';

import { type Address, createPublicClient, createWalletClient, encodeFunctionData, formatUnits, http } from 'viem';

import { type FundedDeposit, waitForFPCDepositToBeClaimableAndClaim } from '../../lib/fpc_claims.js';
import { mirrorOperatorFromSsm } from '../../lib/operator_alias.js';

const FPC_FUNDER_TOKENS = 100n;
const SWAP_POLL_MS = 10_000;

const POOL_NOT_INITIALIZED = '0x486aa307';
const FUNDING_START_BLOCK_KEY = 'fpc-funding-start-block';

export interface FundFpcOpts {
  env: Env;
  version: string;
  plan?: boolean;
  waitMinutes: number;
  noClaim?: boolean;
}

export async function fundFpc(opts: FundFpcOpts): Promise<void> {
  const { env, version, plan, noClaim } = opts;
  const profile = profileFor(env);
  if (profile.l1Token !== 'deploy-test') {
    throw new Error(`fund-fpc: '${env}' binds a seeded ERC20 the deployer cannot mint — fund by hand.`);
  }
  if (!profile.requiresRelayer) {
    throw new Error(`fund-fpc: '${env}' runs no first-party relayer, so nothing would perform the swap.`);
  }
  const state = ProtocolVersionState.forEnv(env, version);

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
  const recordedStartBlock = await state.getParam(FUNDING_START_BLOCK_KEY);
  const startBlock = recordedStartBlock
    ? parseStartBlock(recordedStartBlock, state.versionParam(FUNDING_START_BLOCK_KEY))
    : await publicClient.getBlockNumber();
  if (!plan && !recordedStartBlock) {
    // Persist before minting so a crash or non-blocking apply can resume across an already-emitted event.
    await state.putParam(FUNDING_START_BLOCK_KEY, startBlock.toString());
  }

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
    console.error(`FPCFunder funded for '${version}'. Swap settlement remains pending from L1 block ${startBlock}.`);
    console.error(`Resume later: oxide env fund-fpc --env ${env} --version ${version} --wait-minutes 1440`);
    return;
  }

  const deposit = await waitForFpcSwap(publicClient, fpcFunder as Address, startBlock, opts.waitMinutes);

  if (noClaim) {
    console.error(`--no-claim: the deposit at leaf ${deposit.index} stays claimable.`);
    return;
  }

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
  await state.deleteParam(FUNDING_START_BLOCK_KEY);
  console.error(`FPC beneficiary ${l2Beneficiary.toString()} funded with fee juice for '${version}'.`);
}

function parseStartBlock(raw: string, location: string): bigint {
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error(`${location} must be an unsigned L1 block number, got '${raw}'.`);
  }
  return BigInt(raw);
}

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
    console.error(`Swap does not simulate yet (${message.split('\n')[0]}). The bounty ramps over 24h from deploy.`);
  }
}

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
