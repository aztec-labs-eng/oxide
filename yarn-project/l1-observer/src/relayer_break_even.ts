import { DepositSubsidyAbi } from '@oxide/l1-contracts/abis/DepositSubsidy.js';
import { OperationExecutorAbi } from '@oxide/l1-contracts/abis/OperationExecutor.js';
import { PlainWithdrawalSubsidyAbi } from '@oxide/l1-contracts/abis/PlainWithdrawalSubsidy.js';
import { readForwardingTableRow } from '@oxide/l1-contracts/forwarding_table.js';
import { LegacyOperationExecutorAbi } from '@oxide/l1-contracts/legacy_operation_executor.js';
import { SipaIntent } from '@oxide/l1-contracts/sipa_factory.js';
import { depositBreakEvenBaseFee, withdrawalBreakEvenBaseFee } from '@oxide/oxide-lib/relayer_break_even.js';

import { type Address, type PublicClient, erc20Abi, getAbiItem, getAddress, parseAbi, toFunctionSelector } from 'viem';

import { type CheckResult, settleLabels } from './checks.js';
import {
  type Deployment,
  type DeploymentManifest,
  type PortalTokens,
  defaultToken,
  portalToken,
} from './deployment_manifest.js';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const MAX_PRICE_AGE_SECONDS = 3_600n;
const SUBSIDY_ABI = parseAbi([
  'function PRICE_FEED() view returns (address)',
  'function TOKEN() view returns (address)',
  'function TOKEN_DECIMALS() view returns (uint8)',
]);
const FEED_ABI = parseAbi([
  'function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)',
  'function decimals() view returns (uint8)',
]);
const EXECUTE_SELECTOR = toFunctionSelector(getAbiItem({ abi: OperationExecutorAbi, name: 'execute' })).slice(2);
const LEGACY_EXECUTE_SELECTOR = toFunctionSelector(
  getAbiItem({ abi: LegacyOperationExecutorAbi, name: 'execute' }),
).slice(2);
const WITHDRAWAL_FLOWS = [
  ['withdrawal', 0],
  ['frozen_notes_refund', 1],
  ['frozen_deposit_refund', 2],
  ['unprocessed_deposit_refund', 3],
] as const;
const SWEEP_INTENTS = [
  ['deposit', SipaIntent.Deposit, 'SWEEP_GAS_DEPOSIT_CEILING'],
  ['registration', SipaIntent.Registration, 'SWEEP_GAS_REGISTRATION_CEILING'],
  ['update_metadata', SipaIntent.UpdateMetadata, 'SWEEP_GAS_METADATA_UPDATE_CEILING'],
  ['user_op', SipaIntent.UserOp, 'SWEEP_GAS_USER_OP_CEILING'],
] as const;

export type BreakEvenKind = (typeof WITHDRAWAL_FLOWS)[number][0] | (typeof SWEEP_INTENTS)[number][0];

export type BreakEvenByLabel = Map<string, Map<BreakEvenKind, bigint>>;

export interface RelayerTips {
  withdrawal: bigint;
  refund: bigint;
}

interface RunContext {
  client: PublicClient;
  tips: RelayerTips;
  priorityFeeWei: bigint;
  timestamp: bigint;
}

interface Context extends RunContext {
  legacyExecutor: boolean;
}

type KindValue = [BreakEvenKind, bigint];

export async function readBreakEvenBaseFees(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  portalTokens: PortalTokens;
  tips: RelayerTips;
}): Promise<CheckResult<BreakEvenByLabel>> {
  const { client, manifest, portalTokens, tips } = args;
  const [priorityFeeWei, block] = await Promise.all([client.estimateMaxPriorityFeePerGas(), client.getBlock()]);
  const context: RunContext = { client, tips, priorityFeeWei, timestamp: block.timestamp };
  const labels = [...new Set(manifest.deployments.map(deployment => deployment.label))];
  return settleLabels(
    labels.map(label => ({
      labels: [label],
      run: () => readLabel(context, labelDeployment(manifest, portalTokens, label)),
    })),
  );
}

function labelDeployment(manifest: DeploymentManifest, portalTokens: PortalTokens, label: string): Deployment {
  const deployments = manifest.deployments.filter(deployment => deployment.label === label);
  const token = defaultToken(manifest);
  return deployments.find(deployment => portalToken(portalTokens, deployment.portal) === token) ?? deployments[0];
}

async function readLabel(runContext: RunContext, deployment: Deployment): Promise<Map<BreakEvenKind, bigint>> {
  const legacyExecutor = await readLegacyExecutor(runContext.client, deployment.operationExecutor);
  const context: Context = { ...runContext, legacyExecutor };
  const [withdrawals, sweeps] = await Promise.all([
    readWithdrawalKinds(context, deployment.withdrawalSubsidy),
    readSweepKinds(context, deployment),
  ]);
  return new Map([...withdrawals, ...sweeps]);
}

async function readLegacyExecutor(client: PublicClient, executor: Address | undefined): Promise<boolean> {
  if (executor === undefined) {
    throw new Error('the entry has no operationExecutor');
  }
  const code = (await client.getCode({ address: executor }))?.toLowerCase() ?? '0x';
  if (code.includes(EXECUTE_SELECTOR)) {
    return false;
  }
  if (code.includes(LEGACY_EXECUTE_SELECTOR)) {
    return true;
  }
  throw new Error(`no OperationExecutor execute function in the code at ${executor}`);
}

async function readWithdrawalKinds(context: Context, subsidy: Address): Promise<KindValue[]> {
  if (subsidy === ZERO_ADDRESS) {
    return [];
  }
  const { client, tips } = context;
  const pot = await readPot(context, subsidy);
  return Promise.all(
    WITHDRAWAL_FLOWS.map(async ([kind, flow]): Promise<KindValue> => {
      const [[startPriceWei, maxSubsidy], modeledTxGas] = await Promise.all([
        client.readContract({
          address: subsidy,
          abi: PlainWithdrawalSubsidyAbi,
          functionName: '$flowPricing',
          args: [flow],
        }),
        client.readContract({
          address: subsidy,
          abi: PlainWithdrawalSubsidyAbi,
          functionName: 'modeledTxGas',
          args: [flow],
        }),
      ]);
      const relayerTip = kind === 'withdrawal' ? tips.withdrawal : tips.refund;
      return [kind, withdrawalBreakEvenBaseFee({ ...pot, modeledTxGas, startPriceWei, maxSubsidy, relayerTip })];
    }),
  );
}

async function readSweepKinds(context: Context, deployment: Deployment): Promise<KindValue[]> {
  const { depositSubsidy: subsidy, forwardingTable } = deployment;
  if (subsidy === ZERO_ADDRESS || forwardingTable === undefined) {
    return [];
  }
  const { client } = context;
  const read = <const N extends 'SWEEP_GAS_DEPLOY_ALLOWANCE' | (typeof SWEEP_INTENTS)[number][2]>(functionName: N) =>
    client.readContract({ address: subsidy, abi: DepositSubsidyAbi, functionName });
  const [pot, config, deployAllowance] = await Promise.all([
    readPot(context, subsidy),
    client.readContract({ address: subsidy, abi: DepositSubsidyAbi, functionName: '$depositConfig' }),
    read('SWEEP_GAS_DEPLOY_ALLOWANCE'),
  ]);
  const [approximateMinProfit, maxSubsidy, minFee, , overheadGas] = config;
  const kinds = await Promise.all(
    SWEEP_INTENTS.map(async ([kind, intent, ceilingName]): Promise<KindValue[]> => {
      const [ceiling, row] = await Promise.all([
        read(ceilingName),
        readForwardingTableRow(client, forwardingTable, pot.token, intent),
      ]);
      const sweepGas = ceiling + deployAllowance + overheadGas;
      const input = { ...pot, sweepGas, minFee, approximateMinProfit, maxSubsidy };
      return row === undefined ? [] : [[kind, depositBreakEvenBaseFee({ ...input, sweepTip: row.sweepTip })]];
    }),
  );
  return kinds.flat();
}

async function readPot(context: Context, subsidy: Address) {
  const { client } = context;
  const [feed, token, tokenDecimals] = await Promise.all(
    (['PRICE_FEED', 'TOKEN', 'TOKEN_DECIMALS'] as const).map(functionName =>
      client.readContract({ address: subsidy, abi: SUBSIDY_ABI, functionName }),
    ),
  );
  const [[, answer, , updatedAt], feedDecimals, subsidyBalance] = await Promise.all([
    client.readContract({ address: feed as Address, abi: FEED_ABI, functionName: 'latestRoundData' }),
    client.readContract({ address: feed as Address, abi: FEED_ABI, functionName: 'decimals' }),
    client.readContract({ address: token as Address, abi: erc20Abi, functionName: 'balanceOf', args: [subsidy] }),
  ]);
  if (answer <= 0n || updatedAt > context.timestamp || context.timestamp - updatedAt > MAX_PRICE_AGE_SECONDS) {
    throw new Error(`price feed ${feed} has no fresh positive answer`);
  }
  const tokenWeiPerEth = (answer * 10n ** BigInt(tokenDecimals)) / 10n ** BigInt(feedDecimals);
  return {
    token: getAddress(token as Address),
    tokenWeiPerEth,
    priorityFeeWei: context.priorityFeeWei,
    legacyExecutor: context.legacyExecutor,
    subsidyBalance,
  };
}
