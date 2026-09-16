import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { type FpcBeneficiaryBurn, VersionState } from '@oxide/deploy-lib/state.js';
import { addressSchema, bytes32Schema } from '@oxide/l1-contracts';

import { readFileSync } from 'node:fs';
import { z } from 'zod';

import type { DeploymentEnvManifest } from '../lib/deployment_env_manifest.js';
import { publishDeploymentEnvManifest } from '../lib/deployment_env_manifest.js';
import { runAsScript } from '../lib/entrypoint.js';
import { requireVersionLabel } from './cli_args.js';

/**
 * Standalone (NOT a deploy step): record, for each FPC beneficiary burn taken before the deploy wrote the account
 * factory, the factory that beneficiary binds. A publish refuses a burn without it, because a ClaimFPC binds the
 * factory at its one-shot configure and an unrecorded factory is absent evidence.
 *
 * Two sources must agree, and neither alone resolves a burn:
 *
 * - The configuration the ClaimFPC itself holds. That contract lives on L2 and is not in this repository, so an
 *   operator reads `get_config` on each beneficiary and writes the readings into a file with the node, the block
 *   and the date they read it at. This is the operator's attestation, which the tool trusts and does not check,
 *   and it is the only source that speaks about the binding. The record keeps it beside the value it resolves.
 * - The published entry whose portal and `fpcBeneficiary` both match the burn. The publish freezes both fields, so
 *   a later generation cannot rewrite them. This cross-checks the reading against the record of that day.
 *
 * The factory the deployment env records now is never evidence, and a registration controller's own binding proves
 * what that controller deploys, not what a counterfactual ClaimFPC configured. A burn whose sources are absent or
 * disagree stays unresolved and the operator investigates it.
 *
 * The run prints the plan and writes nothing. `--apply` re-reads the record, refuses a record that changed since
 * the plan read it, and writes the resolved burns back.
 *
 * Accepted risk: the parameter store this record lives in takes no expected version on a write, so a burn recorded
 * between that re-read and the write is still lost. Run the tool while no deploy runs.
 *
 *   deploy:backfill-fpc-factory --deployment-env staging --version v9 --fpc-config readings.json [--apply]
 *
 * Each reading is `{ "beneficiary": "0x…", "accountFactory": "0x…", "source": "<node, block, date>" }`.
 */

/** The frozen published entry that names one burn's portal. */
export interface FrozenEntry {
  portal: string;
  fpcBeneficiary?: string;
  accountFactory?: string;
}

export interface BackfillPlan {
  /** Burns that gain a factory, with the value both sources agree on. */
  resolved: { burn: FpcBeneficiaryBurn; accountFactory: string; source: string }[];
  /** Burns this pass leaves alone, with the reason. */
  unresolved: { burn: FpcBeneficiaryBurn; reason: string }[];
}

function same(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();
}

/** Index the frozen entries by portal. A document that names one portal twice is ambiguous, so it refuses. */
export function frozenByPortal(entries: readonly FrozenEntry[]): Map<string, FrozenEntry> {
  const byPortal = new Map<string, FrozenEntry>();
  for (const entry of entries) {
    const key = entry.portal.toLowerCase();
    if (byPortal.has(key)) {
      throw new Error(
        `the published document names portal ${entry.portal} twice, so its entries cannot identify a burn.`,
      );
    }
    byPortal.set(key, entry);
  }
  return byPortal;
}

/** The readings as they arrive from the file. A cast would accept any shape, so this checks each field. */
const readingsSchema = z.array(
  z.object({
    beneficiary: bytes32Schema,
    accountFactory: addressSchema,
    source: z.string().trim().min(1, 'a reading needs a source: the node, the block and the date it was read at'),
  }),
);

/** Parse and check the readings file. */
/** One operator attestation of what a ClaimFPC's immutable configuration holds. `source` names the node, the
 *  block and the date, so a reviewer can repeat the reading. */
export type FpcConfigReading = z.infer<typeof readingsSchema>[number];

export function parseFpcConfigReadings(raw: unknown): FpcConfigReading[] {
  const parsed = readingsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `the readings file does not hold [{"beneficiary","accountFactory","source"}]: ${parsed.error.issues
        .map(i => `${i.path.join('.') || '(root)'} ${i.message}`)
        .join('; ')}`,
    );
  }
  return parsed.data;
}

/** Refuse to write over a record that changed after the plan read it. */
export function assertBurnsUnchanged(
  planned: readonly FpcBeneficiaryBurn[],
  live: readonly FpcBeneficiaryBurn[],
): void {
  if (JSON.stringify(planned) !== JSON.stringify(live)) {
    throw new Error(
      `the recorded burns changed after this plan read them (${planned.length} then, ${live.length} now), so the ` +
        'write would drop what another run added. Run the plan again against the current record.',
    );
  }
}

/** Index the readings by beneficiary. Two readings of one beneficiary are ambiguous, so they refuse. */
export function readingsByBeneficiary(readings: readonly FpcConfigReading[]): Map<string, FpcConfigReading> {
  const byBeneficiary = new Map<string, FpcConfigReading>();
  for (const reading of readings) {
    const key = reading.beneficiary.toLowerCase();
    if (byBeneficiary.has(key)) {
      throw new Error(`the readings name beneficiary ${reading.beneficiary} twice, so they cannot resolve a burn.`);
    }
    byBeneficiary.set(key, reading);
  }
  return byBeneficiary;
}

/** Decide what each burn gains from the two sources. */
export function planFpcFactoryBackfill(
  burns: readonly FpcBeneficiaryBurn[],
  frozen: ReadonlyMap<string, FrozenEntry>,
  readings: ReadonlyMap<string, FpcConfigReading>,
): BackfillPlan {
  const plan: BackfillPlan = { resolved: [], unresolved: [] };
  const leave = (burn: FpcBeneficiaryBurn, reason: string) => plan.unresolved.push({ burn, reason });
  for (const burn of burns) {
    const entry = burn.portal ? frozen.get(burn.portal.toLowerCase()) : undefined;
    const reading = burn.beneficiary ? readings.get(burn.beneficiary.toLowerCase()) : undefined;
    if (burn.accountFactory !== undefined) {
      if (reading !== undefined && !same(reading.accountFactory, burn.accountFactory)) {
        leave(
          burn,
          `the record names accountFactory ${burn.accountFactory}, but the reading of ${burn.beneficiary} names ` +
            `${reading.accountFactory}. This pass changes no recorded factory.`,
        );
      }
      continue;
    }
    if (!burn.beneficiary) {
      leave(burn, 'the burn names no beneficiary, so no reading identifies it.');
      continue;
    }
    if (reading === undefined) {
      leave(burn, `no reading of ${burn.beneficiary} proves which factory that ClaimFPC configured.`);
      continue;
    }
    if (!burn.portal) {
      leave(burn, 'the burn names no portal, so no published entry cross-checks the reading.');
      continue;
    }
    if (entry === undefined) {
      leave(burn, `no published entry names portal ${burn.portal}, so nothing cross-checks the reading.`);
      continue;
    }
    if (!same(entry.fpcBeneficiary, burn.beneficiary)) {
      leave(
        burn,
        `the published entry of portal ${burn.portal} names fpcBeneficiary ${entry.fpcBeneficiary ?? '(none)'}, ` +
          `not the burn's ${burn.beneficiary}, so it says nothing about this beneficiary.`,
      );
      continue;
    }
    if (!same(entry.accountFactory, reading.accountFactory)) {
      leave(
        burn,
        `the reading of ${burn.beneficiary} names accountFactory ${reading.accountFactory}, but the published ` +
          `entry of portal ${burn.portal} names ${entry.accountFactory ?? '(none)'}.`,
      );
      continue;
    }
    plan.resolved.push({ burn, accountFactory: reading.accountFactory, source: reading.source });
  }
  return plan;
}

/** The recorded burns with every resolved factory written in, in their recorded order. */
export function applyBackfill(burns: readonly FpcBeneficiaryBurn[], plan: BackfillPlan): FpcBeneficiaryBurn[] {
  const gained = new Map(plan.resolved.map(r => [r.burn, r]));
  return burns.map(burn => {
    const r = gained.get(burn);
    return r ? { ...burn, accountFactory: r.accountFactory, accountFactorySource: r.source } : burn;
  });
}

function readReadings(path: string | undefined): FpcConfigReading[] {
  if (!path) {
    throw new Error(
      '--fpc-config <file> is required: read `get_config` on each ClaimFPC beneficiary and record ' +
        '[{"beneficiary","accountFactory","source"}], where source names the node, the block and the date.',
    );
  }
  return parseFpcConfigReadings(JSON.parse(readFileSync(path, 'utf8')) as unknown);
}

export async function run(): Promise<void> {
  const deploymentEnv = parseDeploymentEnvFlag(process.argv);
  const version = requireVersionLabel(parseStringFlag(process.argv, 'version') ?? '');
  const apply = process.argv.includes('--apply');
  const readings = readingsByBeneficiary(readReadings(parseStringFlag(process.argv, 'fpc-config')));
  const state = VersionState.forDeploymentEnv(deploymentEnv, version);
  const envState = DeploymentEnvState.forDeploymentEnv(deploymentEnv);

  const [burns, bucket, distributionId, kmsKeyArn] = await Promise.all([
    state.getFpcBeneficiaryBurns(),
    state.deploymentEnvManifestBucket(),
    state.deploymentEnvManifestCloudfrontId(),
    envState.kmsKeyArn(),
  ]);
  const { before } = await publishDeploymentEnvManifest({
    bucket,
    distributionId,
    kmsKeyArn,
    key: `${deploymentEnv}.v4.json`,
    plan: true,
    mutate: (doc: DeploymentEnvManifest) => doc,
  });

  const plan = planFpcFactoryBackfill(burns, frozenByPortal(before.deployments), readings);
  for (const { burn, accountFactory, source } of plan.resolved) {
    console.log(`RESOLVE ${burn.version} ${burn.beneficiary} -> accountFactory ${accountFactory} (read at ${source})`);
  }
  for (const { burn, reason } of plan.unresolved) {
    console.log(`UNRESOLVED ${burn.version} ${burn.beneficiary}: ${reason}`);
  }
  console.error(
    `${plan.resolved.length} of ${burns.length} recorded burns gain a factory; ${plan.unresolved.length} need ` +
      'investigation.',
  );
  if (!apply) {
    console.error('Plan only. Review it, then re-run with --apply to write the resolved burns.');
    return;
  }
  if (plan.resolved.length === 0) {
    console.error('Nothing to write.');
    return;
  }
  assertBurnsUnchanged(burns, await state.getFpcBeneficiaryBurns());
  await state.replaceFpcBeneficiaryBurns(applyBackfill(burns, plan));
  console.error('Wrote the resolved burns.');
}

runAsScript(import.meta.url, run);
