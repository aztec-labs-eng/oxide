import {
  type Address,
  type PublicClient,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
  encodeFunctionData,
  parseAbi,
  parseEventLogs,
} from 'viem';

import { type Entry, entryUnit, isApp } from '../composer/compose_deployment.js';
import { checkAccount } from '../lib/aws_param_helpers.js';
import { record, requireValue, stringField } from '../lib/commands.js';
import { parseUnitId } from '../lib/unit_id.js';
import { readCurrent, s3Store } from '../lib/unit_record.js';
import { type Json, decimal, operatorAddress, operatorContext, report, sameAddress } from './common.js';

const bindingAbi = parseAbi([
  'function SOURCE_PORTAL() view returns (address)',
  'function DESTINATION_PORTAL() view returns (address)',
  'function PAYOUT_TOKEN() view returns (address)',
  'function SUBSIDY() view returns (address)',
  'function TOKEN() view returns (address)',
  'function EXECUTOR() view returns (address)',
  'function $frozen() view returns (bool)',
]);
const tokenAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address,uint256) returns (bool)',
  'event Transfer(address indexed from,address indexed to,uint256 value)',
]);

export function verifyFundingTransfer(
  receipt: TransactionReceipt,
  item: { id: string; token: string; subsidy: string; amount: string },
  signer: Address,
): void {
  const transfers = parseEventLogs({ abi: tokenAbi, eventName: 'Transfer', logs: receipt.logs });
  requireValue(
    transfers.some(
      log =>
        sameAddress(log.address, item.token) &&
        sameAddress(log.args.from, signer) &&
        sameAddress(log.args.to, item.subsidy) &&
        log.args.value === BigInt(item.amount),
    ),
    `${item.id} receipt has no matching token transfer`,
  );
}

export async function subsidyFundingPlan(
  input: Json,
  entry: Entry,
  signer: Address,
  client: PublicClient,
  completed = new Set<string>(),
) {
  requireValue(isApp(entry), 'subsidy funding needs an app deployment');
  const budgets = Object.entries(record(input.budgets, 'migration budgets'));
  requireValue(budgets.length > 0, 'give at least one migration budget');
  const plan = [];
  const totals = new Map<Address, bigint>();
  const recipients = new Set<string>();
  for (const [id, value] of budgets) {
    parseUnitId('feature', id);
    const feature = entry.features?.[id];
    requireValue(feature?.project === 'migration', `${id} is not a migration feature of this deployment`);
    const subsidy = operatorAddress(feature.contracts.migrationExecutorSubsidy, `${id} subsidy`);
    const executor = operatorAddress(feature.contracts.migrationExecutor, `${id} executor`);
    const token = operatorAddress(feature.variables.payoutToken, `${id} payout token`);
    const source = operatorAddress(feature.variables.sourcePortal, `${id} source Portal`);
    const bridgeId = feature.bridges.destination;
    const bridge = entry.bridges.find(item => item.bridgeId === bridgeId);
    requireValue(bridge, `${id} destination bridge is not in the deployment`);
    requireValue(!recipients.has(subsidy.toLowerCase()), 'two budgets name the same subsidy');
    recipients.add(subsidy.toLowerCase());
    const amount = BigInt(stringField(value, `${id} budget in token base units`, decimal));
    requireValue(amount > 0n && amount < 2n ** 256n, `${id} budget must be a positive uint256`);
    const checks: [
      Address,
      'SOURCE_PORTAL' | 'DESTINATION_PORTAL' | 'PAYOUT_TOKEN' | 'SUBSIDY' | 'TOKEN' | 'EXECUTOR',
      string,
    ][] = [
      [executor, 'SOURCE_PORTAL', source],
      [executor, 'DESTINATION_PORTAL', bridge.portal],
      [executor, 'PAYOUT_TOKEN', token],
      [executor, 'SUBSIDY', subsidy],
      [subsidy, 'SOURCE_PORTAL', source],
      [subsidy, 'DESTINATION_PORTAL', bridge.portal],
      [subsidy, 'TOKEN', token],
      [subsidy, 'EXECUTOR', executor],
    ];
    for (const [target, functionName, expected] of checks) {
      const actual = await client.readContract({ address: target, abi: bindingAbi, functionName });
      requireValue(sameAddress(actual, expected), `${id} ${functionName} differs from the deployment`);
    }
    requireValue(
      await client.readContract({ address: source, abi: bindingAbi, functionName: '$frozen' }),
      `${id} source Portal is not frozen`,
    );
    const balance = await client.readContract({
      address: token,
      abi: tokenAbi,
      functionName: 'balanceOf',
      args: [subsidy],
    });
    if (!completed.has(id)) {
      const simulated = await client.simulateContract({
        account: signer,
        address: token,
        abi: tokenAbi,
        functionName: 'transfer',
        args: [subsidy, amount],
      });
      requireValue(simulated.result === true, `${id} token transfer returned false`);
      const key = token.toLowerCase() as Address;
      totals.set(key, (totals.get(key) ?? 0n) + amount);
    }
    plan.push({
      id,
      subsidy,
      token,
      amount: amount.toString(),
      balance: balance.toString(),
      completed: completed.has(id),
    });
  }
  for (const [token, total] of totals) {
    const held = await client.readContract({
      address: token,
      abi: tokenAbi,
      functionName: 'balanceOf',
      args: [signer],
    });
    requireValue(held >= total, `signer has ${held} of ${token}, but the combined budgets need ${total}`);
  }
  return plan;
}

export async function fundMigrationSubsidies(args: string[]): Promise<void> {
  const context = await operatorContext(args, 'fund_migration_subsidies');
  try {
    const { input, environment, client, signer, journal } = context;
    checkAccount(environment.name);
    const bucket = stringField(process.env.RELEASE_BUCKET, 'RELEASE_BUCKET');
    const id = parseUnitId('entry', input.deploymentId);
    const current = readCurrent(s3Store(bucket, environment.name), entryUnit, id);
    requireValue(current, `${id} has no deployment entry`);
    journal.bind('deployment', current.ref, context.write);
    const completed = new Set<string>();
    const receipts = new Map<string, TransactionReceipt>();
    for (const featureId of Object.keys(record(input.budgets, 'migration budgets'))) {
      const signed = journal.transaction(featureId);
      if (!signed) {
        continue;
      }
      try {
        const receipt = await client.getTransactionReceipt({ hash: signed.hash });
        requireValue(receipt.status === 'success', `${featureId} funding transaction reverted`);
        completed.add(featureId);
        receipts.set(featureId, receipt);
      } catch (error) {
        // Only an absent receipt can be resumed. RPC failures and reverted receipts stop the command.
        if (!(error instanceof TransactionReceiptNotFoundError)) {
          throw error;
        }
      }
    }
    const plan = await subsidyFundingPlan(input, current.record.entry, signer, client, completed);
    for (const item of plan) {
      const receipt = receipts.get(item.id);
      if (receipt) {
        verifyFundingTransfer(receipt, item, signer);
      }
    }
    for (const item of plan) {
      if (!context.write || item.completed) {
        continue;
      }
      const receipt = await context.send(
        item.id,
        item.token,
        encodeFunctionData({ abi: tokenAbi, functionName: 'transfer', args: [item.subsidy, BigInt(item.amount)] }),
      );
      verifyFundingTransfer(receipt, item, signer);
      item.completed = true;
      item.balance = (
        await client.readContract({
          address: item.token,
          abi: tokenAbi,
          functionName: 'balanceOf',
          args: [item.subsidy],
        })
      ).toString();
    }
    report(context.directory, { environment: environment.name, write: context.write, deploymentId: id, budgets: plan });
  } finally {
    context.close();
  }
}
