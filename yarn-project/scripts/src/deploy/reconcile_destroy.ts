import { approve } from '@oxide/deploy-lib/approval.js';
import { parseEnvFlag } from '@oxide/deploy-lib/env.js';

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertEnvironmentDestroyAllowed } from './environment_destroy.js';
import { prefixedLineWriter } from './wave_runner.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const STACK_TOOL = path.join(REPO_ROOT, 'deploy', 'util', 'terraform-stack.sh');

export const DESTROY_RECONCILE_TARGETS = [
  ['world', 'pre'],
  ['protocol', '20-platform'],
  ['protocol', '20-tee-fleet'],
  ['resolver', '00-core'],
  ['resolver', '20-edge'],
  ['resolver', '20-data'],
  ['relayer', 'bootstrap'],
] as const;

async function runPhase(env: string, action: 'reconcile-destroy-plan' | 'reconcile-destroy'): Promise<string[]> {
  const results = await Promise.all(
    DESTROY_RECONCILE_TARGETS.map(async ([tree, stack]) => {
      const id = `${tree}:${stack}`;
      const output = prefixedLineWriter(`[${id}] `);
      process.stderr.write(`[${id}] ${action} started\n`);
      const code = await new Promise<number>(resolve => {
        const child = spawn(STACK_TOOL, [action, stack, ...(action === 'reconcile-destroy' ? ['--yes'] : [])], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, ENV_NAME: env, DEPLOYABLE: tree },
        });
        child.stdout.on('data', chunk => output.write(chunk as Buffer));
        child.stderr.on('data', chunk => output.write(chunk as Buffer));
        child.on('close', value => resolve(value ?? 1));
      });
      output.end();
      process.stderr.write(`[${id}] ${action} finished (exit ${code})\n`);
      return code === 0 ? undefined : id;
    }),
  );
  return results.filter((id): id is string => id !== undefined);
}

export async function reconcileDestroyCommand(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  assertEnvironmentDestroyAllowed(env);
  await approve(env, {
    yes: argv.includes('--yes'),
    question: `Reconcile destroy-safety settings across ${DESTROY_RECONCILE_TARGETS.length} states on '${env}'?`,
    phrase: `reconcile ${env}`,
  });

  process.stderr.write(`\noxide env reconcile-destroy: env=${env} states=${DESTROY_RECONCILE_TARGETS.length}\n`);
  const planFailures = await runPhase(env, 'reconcile-destroy-plan');
  if (planFailures.length > 0) {
    throw new Error(
      `destroy-protection planning failed for ${planFailures.join(', ')}. No reconciliation or destroy ran; ` +
        `fix the rejected drift and retry 'oxide env reconcile-destroy --env ${env}'.`,
    );
  }

  process.stderr.write('All reconciliation plans are safe; applying them concurrently.\n');
  const applyFailures = await runPhase(env, 'reconcile-destroy');
  if (applyFailures.length > 0) {
    throw new Error(
      `destroy-protection reconciliation failed for ${applyFailures.join(', ')}. No destroy ran; ` +
        `successful states are safe and idempotent, so retry 'oxide env reconcile-destroy --env ${env}'.`,
    );
  }
  process.stderr.write(`Reconciled destroy protections across ${DESTROY_RECONCILE_TARGETS.length} states.\n`);
}
