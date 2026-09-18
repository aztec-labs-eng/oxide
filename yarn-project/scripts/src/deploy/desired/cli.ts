import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { runAsScript } from '../../lib/entrypoint.js';
import { adoptEnvironment } from './adopt.js';
import { applyResources } from './apply.js';
import { createDesiredContext } from './context.js';
import { resolveGraph } from './graph.js';
import { implementationDigest } from './implementation.js';
import { acquireApplyLock } from './lock.js';
import { PhaseSchema, formatPlan, readPlan, savePlan, writePlan } from './plan.js';
import { readDesiredEnvironment } from './spec.js';

export async function run(argv = process.argv.slice(2)): Promise<void> {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      'plan-only': { type: 'boolean' },
      'frontend-profile': { type: 'string' },
      'frontend-checkout': { type: 'string' },
      env: { type: 'string' },
      file: { type: 'string' },
      operation: { type: 'string' },
      target: { type: 'string', multiple: true },
      out: { type: 'string' },
      plan: { type: 'string' },
      profile: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  const { values, positionals } = parsed;
  if (values.help || !positionals.length) {
    console.log(
      'Usage: deploy/deploy plan --env staging [--file deployments/staging.json] --operation converge --out plan.json [--target resource]\n       deploy/deploy apply|publish|frontend --env staging --plan plan.json\n       deploy/deploy action approve-pcr0|cutover|fund --env staging --plan plan.json\n       deploy/deploy adopt-environment --env staging [--plan-only]\n       All commands accept --file, --profile, --frontend-checkout and --frontend-profile.',
    );
    return;
  }
  const [command, action] = positionals;
  const operation =
    command === 'action'
      ? PhaseSchema.parse(action)
      : command === 'publish' || command === 'frontend'
        ? command
        : 'converge';
  if (
    !['plan', 'apply', 'publish', 'frontend', 'action', 'adopt-environment'].includes(command) ||
    positionals.length !== (command === 'action' ? 2 : 1) ||
    (command === 'action' && !['approve-pcr0', 'cutover', 'fund'].includes(action))
  ) {
    throw new Error('Unknown desired deployment command. Use --help.');
  }
  if (!values.env) {
    throw new Error('--env is required.');
  }
  const desired = readDesiredEnvironment(values.file ?? path.resolve('deployments', `${values.env}.json`));
  if (desired.spec.environment !== values.env) {
    throw new Error('The desired-state file selects another environment.');
  }
  const applying = !['plan', 'adopt-environment'].includes(command);
  if (applying && !values.plan) {
    throw new Error('Apply requires --plan with a reviewed saved plan.');
  }
  if (values['plan-only'] && command !== 'adopt-environment') {
    throw new Error('--plan-only is only valid for adopt-environment.');
  }
  if (command === 'adopt-environment' && (values.plan || values.out || values.operation || values.target)) {
    throw new Error('Adoption does not accept plan, operation or target overrides.');
  }
  const saved = applying ? readPlan(values.plan!) : undefined;
  if (command === 'plan' && (!values.out || values.plan)) {
    throw new Error('Planning requires --out and does not accept --plan.');
  }
  if (
    saved &&
    (saved.phase !== operation || saved.environment !== values.env || values.target || values.operation || values.out)
  ) {
    throw new Error('Apply must use the saved operation, environment and selection without overrides.');
  }
  const context = await createDesiredContext(desired.spec, values.profile);
  let release: (() => Promise<void>) | undefined;
  let graph: Awaited<ReturnType<typeof resolveGraph>> | undefined;
  try {
    if (command === 'adopt-environment') {
      if (!values['plan-only']) {
        release = await acquireApplyLock(context, desired.digest);
      }
      await adoptEnvironment(context, values['plan-only'] ?? false);
      return;
    }
    const planDirectory = path.resolve(`${values.out ?? values.plan}.files`);
    mkdirSync(planDirectory, { recursive: true, mode: 0o700 });
    const implementation = implementationDigest();
    const identity = {
      environment: desired.spec.environment,
      desiredDigest: desired.digest,
      implementationDigest: implementation,
    };
    if (saved && (saved.desiredDigest !== desired.digest || saved.implementationDigest !== implementation)) {
      throw new Error('The desired state or implementation changed. Save a new plan.');
    }
    if (saved) {
      release = await acquireApplyLock(context, saved.digest);
    }
    const now = saved?.createdAt ?? new Date().toISOString();
    graph = await resolveGraph(context, {
      sourceDirectory: path.dirname(desired.file),
      planDirectory,
      savedPlan: saved,
      now,
      frontendCheckout: values['frontend-checkout'],
      frontendProfile: values['frontend-profile'],
    });
    if (!saved) {
      const plan = savePlan(
        {
          ...identity,
          phase: PhaseSchema.parse(values.operation ?? 'converge'),
          targets: values.target ?? [],
          nodes: await graph.resources.observe(),
        },
        now,
      );
      writePlan(path.resolve(values.out!), plan);
      console.log(formatPlan(plan));
    } else {
      await applyResources(saved, graph.resources, identity, console.log, () => {
        if (
          implementationDigest() !== implementation ||
          readDesiredEnvironment(desired.file).digest !== desired.digest
        ) {
          throw new Error('Deployment inputs changed during apply. Save a new plan.');
        }
      });
      console.log(`Applied saved ${saved.phase} plan ${saved.digest}.`);
    }
  } catch (error) {
    throw await context.publicError(error);
  } finally {
    try {
      await graph?.close();
    } finally {
      try {
        if (context.pendingOperations.size && release) {
          console.error(
            `The apply lock is retained because remote operations may still be running: ${[...context.pendingOperations].join(', ')}. Inspect these operations before removing the lock.`,
          );
        } else {
          await release?.();
        }
      } finally {
        context.aws.ssm.destroy();
        context.aws.secrets.destroy();
      }
    }
  }
}

runAsScript(import.meta.url, run);
