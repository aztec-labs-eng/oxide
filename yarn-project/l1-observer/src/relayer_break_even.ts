import { createLogger } from '@aztec-labs/foundation/log';

import { DepositSubsidyAbi } from '@oxide/l1-contracts/abis/DepositSubsidy.js';
import { PlainWithdrawalSubsidyAbi } from '@oxide/l1-contracts/abis/PlainWithdrawalSubsidy.js';
import { type ForwardingTableRow, readForwardingTableRow } from '@oxide/l1-contracts/forwarding_table.js';
import { readOperationExecutorVersion } from '@oxide/l1-contracts/legacy_operation_executor.js';
import { depositBreakEvenBaseFee, withdrawalMinTip } from '@oxide/oxide-lib/relayer_break_even.js';

import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  type PublicClient,
  erc20Abi,
  getAddress,
  parseAbi,
} from 'viem';

import { type CheckResult, settleLabels } from './checks.js';
import type { Deployment, DeploymentManifest } from './deployment_manifest.js';
import { readTokenSymbol } from './l1_stats.js';
import { readTokenWeiPerEth } from './price_feed.js';

const log = createLogger('oxide:l1-observer:relayer-break-even');
const loggedSkips = new Set<string>();

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const SUBSIDY_ABI = parseAbi([
  'function PRICE_FEED() view returns (address)',
  'function TOKEN() view returns (address)',
  'function TOKEN_DECIMALS() view returns (uint8)',
]);
const WITHDRAWAL_FLOWS = [
  ['withdrawal', 0],
  ['frozen_notes_refund', 1],
  ['frozen_deposits_refund', 2],
  ['unprocessed_deposit_refund', 3],
] as const;
const SWEEP_KINDS = [
  ['deposit', 'depositSIPAFactory'],
  ['registration', 'registrationSIPAFactory'],
  ['add_passkey', 'addPasskeySIPAFactory'],
] as const;

export type WithdrawalKind = (typeof WITHDRAWAL_FLOWS)[number][0];

export type SweepKind = (typeof SWEEP_KINDS)[number][0];

export type RelayerPrice =
  | { measure: 'minTip'; kind: WithdrawalKind; tokenSymbol: string; tokenDecimals: number; value: bigint }
  | { measure: 'breakEven'; kind: SweepKind; tokenSymbol: string; value: bigint };

export type RelayerPricesByLabel = Map<string, RelayerPrice[]>;

interface RunContext {
  client: PublicClient;
  priorityFeeWei: bigint;
  baseFeeWei: bigint;
  block: { number: bigint; timestamp: bigint };
}

interface Context extends RunContext {
  label: string;
  legacyExecutor: boolean;
}

interface PricedDeployment extends Deployment {
  operationExecutor: Address;
}

export async function readRelayerPrices(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
}): Promise<CheckResult<RelayerPricesByLabel>> {
  const { client, manifest } = args;
  const [priorityFeeWei, block] = await Promise.all([client.estimateMaxPriorityFeePerGas(), client.getBlock()]);
  if (block.baseFeePerGas === null || block.baseFeePerGas === undefined) {
    throw new Error(`L1 block ${block.number} has no base fee`);
  }
  const context: RunContext = { client, priorityFeeWei, baseFeeWei: block.baseFeePerGas, block };
  const labels = [...new Set(manifest.deployments.map(deployment => deployment.label))];
  const tasks = labels.flatMap(label => {
    const deployments = pricedDeployments(manifest, label);
    return deployments.length === 0 ? [] : [{ labels: [label], run: () => readLabel(context, deployments) }];
  });
  return settleLabels(tasks);
}

function pricedDeployments(manifest: DeploymentManifest, label: string): PricedDeployment[] {
  return manifest.deployments.flatMap(deployment => {
    const { operationExecutor } = deployment;
    if (deployment.label !== label) {
      return [];
    }
    if (operationExecutor === undefined) {
      const message = `label ${label} portal ${deployment.portal} has no operationExecutor; the break-even check skips it`;
      logSkipOnce(`${label}:${deployment.portal}`, message);
      return [];
    }
    return [{ ...deployment, operationExecutor }];
  });
}

async function readLabel(runContext: RunContext, deployments: PricedDeployment[]): Promise<RelayerPrice[]> {
  const prices = await Promise.all(deployments.map(deployment => readDeployment(runContext, deployment)));
  const unique = new Map(prices.flat().map(price => [`${price.tokenSymbol}:${price.kind}`, price]));
  return [...unique.values()];
}

async function readDeployment(runContext: RunContext, deployment: PricedDeployment): Promise<RelayerPrice[]> {
  const version = await readOperationExecutorVersion(runContext.client, deployment.operationExecutor);
  const context: Context = { ...runContext, label: deployment.label, legacyExecutor: version === 'legacy' };
  const [withdrawals, sweeps] = await Promise.all([
    readWithdrawalKinds(context, deployment.withdrawalSubsidy),
    readSweepKinds(context, deployment),
  ]);
  return [...withdrawals, ...sweeps];
}

async function skipKindOnRevert<T>(context: Context, kind: WithdrawalKind | SweepKind, read: () => Promise<T[]>) {
  try {
    return await read();
  } catch (error) {
    if (!isMissingRead(error)) {
      throw error;
    }
    const message = `label ${context.label} cannot read the inputs of ${kind}; the break-even check skips it`;
    logSkipOnce(`${context.label}:${kind}`, message);
    return [];
  }
}

function isMissingRead(error: unknown): boolean {
  const missing = (cause: unknown) =>
    cause instanceof ContractFunctionRevertedError || cause instanceof ContractFunctionZeroDataError;
  return error instanceof BaseError && error.walk(missing) !== null;
}

function logSkipOnce(key: string, message: string): void {
  if (!loggedSkips.has(key)) {
    loggedSkips.add(key);
    log.info(message);
  }
}

async function readWithdrawalKinds(context: Context, subsidy: Address): Promise<RelayerPrice[]> {
  if (subsidy === ZERO_ADDRESS) {
    return [];
  }
  const { client } = context;
  const pot = await readPot(context, subsidy);
  const kinds = await Promise.all(
    WITHDRAWAL_FLOWS.map(([kind, flow]) =>
      skipKindOnRevert(context, kind, async (): Promise<RelayerPrice[]> => {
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
        const value = withdrawalMinTip({
          ...pot,
          baseFeeWei: context.baseFeeWei,
          modeledTxGas,
          startPriceWei,
          maxSubsidy,
        });
        return [{ measure: 'minTip', kind, tokenSymbol: pot.tokenSymbol, tokenDecimals: pot.tokenDecimals, value }];
      }),
    ),
  );
  return kinds.flat();
}

async function readSweepKinds(context: Context, deployment: Deployment): Promise<RelayerPrice[]> {
  const { depositSubsidy: subsidy, forwardingTable } = deployment;
  if (subsidy === ZERO_ADDRESS || forwardingTable === undefined) {
    return [];
  }
  const { client } = context;
  const [pot, config, deployAllowance] = await Promise.all([
    readPot(context, subsidy),
    client.readContract({ address: subsidy, abi: DepositSubsidyAbi, functionName: '$depositConfig' }),
    client.readContract({ address: subsidy, abi: DepositSubsidyAbi, functionName: 'SWEEP_GAS_DEPLOY_ALLOWANCE' }),
  ]);
  const [targetRelayerProfit, maxSubsidy] = config;
  const kinds = await Promise.all(
    SWEEP_KINDS.map(sweepKind =>
      skipKindOnRevert(context, sweepKind[0], async (): Promise<RelayerPrice[]> => {
        const kind = sweepKind[0];
        const priced = await readSweepPricing(client, deployment, {
          subsidy,
          forwardingTable,
          token: pot.token,
          sweepKind,
        });
        if (priced === undefined) {
          return [];
        }
        const { ceiling, row } = priced;
        const sweepGas = ceiling + deployAllowance;
        const input = { ...pot, sweepGas, targetRelayerProfit, maxSubsidy };
        const value = depositBreakEvenBaseFee({ ...input, sweepTip: row.sweepTip });
        return [{ measure: 'breakEven', kind, tokenSymbol: pot.tokenSymbol, value }];
      }),
    ),
  );
  return kinds.flat();
}

async function readSweepPricing(
  client: PublicClient,
  deployment: Deployment,
  {
    subsidy,
    forwardingTable,
    token,
    sweepKind: [, factoryField],
  }: { subsidy: Address; forwardingTable: Address; token: Address; sweepKind: (typeof SWEEP_KINDS)[number] },
): Promise<{ ceiling: bigint; row: ForwardingTableRow } | undefined> {
  const factory = deployment[factoryField];
  if (factory === undefined) {
    return undefined;
  }
  const [[listed, ceiling], row] = await Promise.all([
    client.readContract({
      address: subsidy,
      abi: DepositSubsidyAbi,
      functionName: '$sweepGasCeilings',
      args: [factory],
    }),
    readForwardingTableRow(client, forwardingTable, token, factory),
  ]);
  return row === undefined || !listed || ceiling === 0n ? undefined : { ceiling, row };
}

async function readPot(context: Context, subsidy: Address) {
  const { client, block } = context;
  const [feed, rawToken, tokenDecimals] = await Promise.all(
    (['PRICE_FEED', 'TOKEN', 'TOKEN_DECIMALS'] as const).map(functionName =>
      client.readContract({ address: subsidy, abi: SUBSIDY_ABI, functionName }),
    ),
  );
  const token = getAddress(rawToken as Address);
  const [tokenWeiPerEth, subsidyBalance, tokenSymbol] = await Promise.all([
    readTokenWeiPerEth(client, { feed: feed as Address, tokenDecimals: tokenDecimals as number }, block.timestamp),
    client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [subsidy] }),
    readTokenSymbol({ client, token, blockNumber: block.number }),
  ]);
  return {
    token,
    tokenSymbol,
    tokenDecimals: tokenDecimals as number,
    tokenWeiPerEth,
    priorityFeeWei: context.priorityFeeWei,
    legacyExecutor: context.legacyExecutor,
    subsidyBalance,
  };
}
