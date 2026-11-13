import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { createAwsBackend, deploymentScope, readStoredJournal } from 'etherplan';
import { createPublicClient, http } from 'viem';

import { parseJson, requireValue } from '../lib/commands.js';

// The fields of a journal record that show whether its transaction is finished.
export interface JournalEntry {
  planHash: string;
  actionId: string;
  sequence: number;
  phase: string;
  code?: unknown;
  replacement?: unknown;
}

// A transaction whose latest record has one of these phases can still change the chain.
const livePhases = new Set(['signed', 'broadcast-attempt', 'broadcast', 'receipt']);

// The plans that have an unfinished transaction, oldest first. This is the rule of Etherplan's apply
// (liveTransactions in src/execution/journal.ts): an action is unfinished when it has a signed transaction and its
// latest record is in a live phase, is the intent of a replacement, or is a failure with the code nonce-race.
// Etherplan with the AWS backend applies no other plan while such a transaction exists.
export function unfinishedPlanHashes(records: JournalEntry[]): string[] {
  const actions = new Map<string, JournalEntry[]>();
  for (const entry of [...records].sort((a, b) => a.sequence - b.sequence)) {
    const key = `${entry.planHash}\u0000${entry.actionId}`;
    actions.set(key, [...(actions.get(key) ?? []), entry]);
  }
  const plans = new Set<string>();
  for (const entries of actions.values()) {
    const latest = entries.at(-1)!;
    if (!entries.some(entry => entry.phase === 'signed')) continue;
    if (
      livePhases.has(latest.phase) ||
      (latest.phase === 'intent' && Boolean(latest.replacement)) ||
      (latest.phase === 'failed' && latest.code === 'nonce-race')
    ) {
      plans.add(latest.planHash);
    }
  }
  return [...plans];
}

// The saved plan that a rerun must continue, or null when no plan is unfinished. The job cap on the spend also
// applies to a saved plan, because apply takes its cap from the plan.
export function selectUnfinishedPlan<Plan extends { planHash: string; maxSpendWei?: unknown }>(
  hashes: string[],
  plans: Map<string, Plan>,
  maxSpendWei: string | undefined,
): Plan | null {
  if (hashes.length === 0) return null;
  requireValue(
    hashes.length === 1,
    `Etherplan plans ${hashes.join(', ')} each have an unfinished transaction; continue them by hand, oldest first`,
  );
  const plan = plans.get(hashes[0]!);
  requireValue(plan, `the backend has no saved plan ${hashes[0]}`);
  if (maxSpendWei !== undefined) {
    requireValue(/^[0-9]+$/.test(maxSpendWei), 'ETHERPLAN_MAX_SPEND_WEI must be an unsigned integer');
    requireValue(
      typeof plan.maxSpendWei === 'string' && /^[0-9]+$/.test(plan.maxSpendWei),
      `saved plan ${plan.planHash} has no spend cap`,
    );
    requireValue(
      BigInt(plan.maxSpendWei) <= BigInt(maxSpendWei),
      `unfinished plan ${plan.planHash} can spend ${plan.maxSpendWei} wei, more than ETHERPLAN_MAX_SPEND_WEI ` +
        `(${maxSpendWei}); continue it with the spend cap of the run that made it`,
    );
  }
  return plan;
}

// etherplan_unfinished_plan BACKEND_JSON PLAN_OUT: when a saved plan of the backend scope has an unfinished
// transaction, write that plan to PLAN_OUT and print its hash. Print nothing when no plan is unfinished.
export async function etherplanUnfinishedPlan(args: string[]): Promise<void> {
  const [backendFile, out, ...extra] = args;
  requireValue(backendFile && out && extra.length === 0, 'usage: etherplan_unfinished_plan BACKEND_JSON PLAN_OUT');
  const rpcUrl = process.env.ETH_RPC_URL;
  requireValue(rpcUrl, 'ETH_RPC_URL is required');
  const config = parseJson(readFileSync(backendFile), 'Etherplan backend config') as {
    tableName: string;
    kmsKeyId: string;
    bucket?: string;
    prefix?: string;
    scope: unknown;
  };
  requireValue(config.bucket, 'the Etherplan backend config has no plan bucket');

  const client = createPublicClient({ transport: http(rpcUrl) });
  const [chainId, genesis] = await Promise.all([client.getChainId(), client.getBlock({ blockNumber: 0n })]);
  const scope = deploymentScope(config.scope, { id: chainId, genesisHash: genesis.hash });
  const backend = createAwsBackend({
    tableName: config.tableName,
    kmsKeyId: config.kmsKeyId,
    bucket: config.bucket,
    ...(config.prefix ? { prefix: config.prefix } : {}),
  });
  const hashes = unfinishedPlanHashes(await readStoredJournal(backend.journalStore, scope));
  const plans = new Map<string, Awaited<ReturnType<NonNullable<typeof backend.planStore>['read']>>>();
  if (hashes.length === 1) {
    requireValue(backend.planStore, 'the Etherplan backend has no plan store');
    plans.set(hashes[0]!, await backend.planStore.read(scope, hashes[0] as `0x${string}`));
  }
  const plan = selectUnfinishedPlan(hashes, plans, process.env.ETHERPLAN_MAX_SPEND_WEI);
  if (!plan) return;
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(plan, null, 2)}\n`, { mode: 0o600 });
  console.log(plan.planHash);
}
