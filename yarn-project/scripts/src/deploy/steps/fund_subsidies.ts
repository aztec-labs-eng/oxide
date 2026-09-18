import { AztecAddress } from '@aztec/aztec.js/addresses';
import { createEthereumChain } from '@aztec/ethereum/chain';

import { hydrateProcessEnvFor, parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { withL1PriorityFee } from '@oxide/deploy-lib/l1_fees.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { IFPCFunderAbi, TestERC20Abi } from '@oxide/l1-contracts';

import { type Address, type Hex, createPublicClient, createWalletClient, formatUnits, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { runAsScript } from '../../lib/entrypoint.js';
import { type FundedDeposit, waitForFPCDepositToBeClaimableAndClaim } from '../../lib/fpc_claims.js';
import { mirrorOperatorFromSsm } from '../../lib/operator_alias.js';
import type { StepOpts } from '../cli_args.js';

/** Whole tokens each subsidy manager is topped up to (scaled by the token's live decimals). */
const TARGET_TOKENS = 10_000n;
/** Whole tokens the FPCFunder is topped up to — small, since the uniswap testnet pools are not large. */
const FPC_FUNDER_TOKENS = 100n;
/** How long to wait for a relayer to swap the FPCFunder balance into fee juice. */
const FPC_SWAP_TIMEOUT_MS = 10 * 60_000;
const FPC_SWAP_POLL_MS = 10_000;

/**
 * Mint the test token to the version's subsidy contracts so they can pay out. Each settles subsidies from
 * its own token balance: the DepositSubsidyManager tops up sweep rewards, the WithdrawalSubsidy pays
 * withdrawal and refund profits, and the ProverSubsidy pays prover batch profits. Tops each up to
 * {@link TARGET_TOKENS} whole tokens, so re-runs are no-ops once funded. Also tops the FPCFunder up to
 * {@link FPC_FUNDER_TOKENS} tokens, waits until a relayer swaps them into fee juice, and claims the
 * resulting deposit on L2 for the funder's beneficiary (the operator account sends the claim) — this part
 * runs on every invocation, since a swapped funder is empty again. Set OXIDE_SKIP_FPC_CLAIM=true to stop
 * after the swap; the deposit stays claimable and a later claim takes it. Test deployment envs only — the
 * profile excludes this step where the underlying is a seeded real ERC20 nobody can mint.
 *
 *   --deployment-env dev --version v4 [--plan]
 */
export async function run(opts?: StepOpts): Promise<void> {
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const plan = opts?.plan ?? process.argv.includes('--plan');
  const skipFpcClaim = process.env.OXIDE_SKIP_FPC_CLAIM === 'true';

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

  const [token, depositSubsidyManager, withdrawalSubsidy, proverSubsidy, fpcFunder, chainId, l1RpcUrl] =
    await Promise.all([
      state.token(),
      state.getDepositSubsidyManager(),
      state.getWithdrawalSubsidy(),
      state.getProverSubsidy(),
      state.getFpcFunder(),
      state.chainId(),
      state.l1RpcUrl(),
    ]);
  if (!depositSubsidyManager || !withdrawalSubsidy || !proverSubsidy || !fpcFunder) {
    throw new Error(`no subsidy contracts / FPC funder for '${version}' — run the 01-l1 step first.`);
  }

  const chain = withL1PriorityFee(createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo);
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl) });
  // Funded logs from here on prove the swap + deposit this run pays for (or one still in flight).
  const startBlock = await publicClient.getBlockNumber();

  const decimals = await publicClient.readContract({
    address: token as Address,
    abi: TestERC20Abi,
    functionName: 'decimals',
  });
  const target = TARGET_TOKENS * 10n ** BigInt(decimals);

  const fpcFunderTarget = FPC_FUNDER_TOKENS * 10n ** BigInt(decimals);

  const recipients: [string, Address, bigint][] = [
    ['DepositSubsidyManager', depositSubsidyManager as Address, target],
    ['WithdrawalSubsidy', withdrawalSubsidy as Address, target],
    ['ProverSubsidy', proverSubsidy as Address, target],
    ['FPCFunder', fpcFunder as Address, fpcFunderTarget],
  ];
  const shortfalls: [string, Address, bigint][] = [];
  for (const [label, address, recipientTarget] of recipients) {
    const balance = await publicClient.readContract({
      address: token as Address,
      abi: TestERC20Abi,
      functionName: 'balanceOf',
      args: [address],
    });
    if (balance >= recipientTarget) {
      console.log(`${label} ${address} already holds ${formatUnits(balance, decimals)} tokens; skipping.`);
    } else {
      shortfalls.push([label, address, recipientTarget - balance]);
    }
  }
  if (plan) {
    for (const [label, address, amount] of shortfalls) {
      console.log(`--plan: would mint ${formatUnits(amount, decimals)} tokens to the ${label} (${address}).`);
    }
    console.log(
      skipFpcClaim
        ? '--plan: would wait until a relayer swaps the FPCFunder balance into fee juice, then stop ' +
            '(OXIDE_SKIP_FPC_CLAIM is set).'
        : '--plan: would wait until a relayer swaps the FPCFunder balance into fee juice, then claim the ' +
            'deposit on L2 for the beneficiary.',
    );
    return;
  }

  if (shortfalls.length > 0) {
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
    console.error(`Subsidy contracts + FPC funder funded for '${version}'.`);
  }

  const deposit = await waitForFpcSwap(publicClient, fpcFunder as Address, startBlock);

  if (skipFpcClaim) {
    console.error(`OXIDE_SKIP_FPC_CLAIM is set; the deposit at leaf ${deposit.index} stays claimable.`);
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
  await hydrateProcessEnvFor(deploymentEnv, version);
  const operatorAlias = await mirrorOperatorFromSsm(deploymentEnv, version);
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

/** Poll the funder's `Funded` logs from `fromBlock` — positive proof of the swap + fee juice deposit, with the
 *  L1→L2 message key and inbox leaf index that locate the deposit. */
async function waitForFpcSwap(
  publicClient: ReturnType<typeof createPublicClient>,
  fpcFunder: Address,
  fromBlock: bigint,
): Promise<FundedDeposit> {
  console.error(`Waiting for a relayer to swap the FPCFunder balance into fee juice (${fpcFunder})...`);
  const deadline = Date.now() + FPC_SWAP_TIMEOUT_MS;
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
    await new Promise(resolve => setTimeout(resolve, FPC_SWAP_POLL_MS));
  }
  throw new Error(
    `no Funded event from the FPCFunder after ${FPC_SWAP_TIMEOUT_MS / 60_000} minutes — is a relayer running ` +
      `in fpc-funding mode for this version?`,
  );
}

runAsScript(import.meta.url, run);
