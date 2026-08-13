import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Runs an infra/ Terraform root as a deploy step and returns its outputs.
 *
 * Inputs go in as a generated `.tfvars.json` under a 0700 temp dir rather than as `-var` flags: the
 * deployment-env root takes an L1 RPC URL carrying a provider API key, and argv is world-readable.
 * The file is removed whatever the outcome.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const WRAPPER = path.join(REPO_ROOT, 'deploy', 'terraform.sh');

export type TerraformRoot = 'version' | 'deployment-env';
export type TerraformAction = 'apply' | 'plan' | 'destroy';

export interface TerraformRun {
  root: TerraformRoot;
  deploymentEnv: string;
  /** Required for the `version` root; it scopes the state key. */
  version?: string;
  action?: TerraformAction;
  vars: Record<string, unknown>;
}

/** One `terraform output -json` entry. */
interface OutputEntry {
  value: unknown;
}

export function runTerraform(run: TerraformRun): Record<string, unknown> {
  const dir = mkdtempSync(path.join(tmpdir(), 'oxide-tf-'));
  const varsFile = path.join(dir, 'deploy.tfvars.json');
  try {
    writeFileSync(varsFile, JSON.stringify(run.vars, null, 2), { mode: 0o600 });

    const result = spawnSync('bash', [WRAPPER], {
      stdio: ['inherit', 'pipe', 'inherit'],
      env: {
        ...process.env,
        TF_ROOT: run.root,
        TF_ACTION: run.action ?? 'apply',
        TF_VARS_FILE: varsFile,
        DEPLOYMENT_ENV_NAME: run.deploymentEnv,
        ...(run.version ? { VERSION: run.version } : {}),
      },
    });
    if (result.status !== 0) {
      throw new Error(
        `terraform ${run.action ?? 'apply'} on infra/${run.root} failed ` +
          `(exit ${result.status ?? 'signal ' + result.signal}).`,
      );
    }
    return run.action === 'destroy' ? {} : parseOutputs(result.stdout.toString(), run.root);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function parseOutputs(stdout: string, root: TerraformRoot): Record<string, unknown> {
  const lines = stdout
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  const last = lines[lines.length - 1];
  let parsed: Record<string, OutputEntry>;
  try {
    parsed = JSON.parse(last ?? '') as Record<string, OutputEntry>;
  } catch {
    throw new Error(`infra/${root}: terraform emitted no outputs JSON (got: ${last?.slice(0, 200)})`);
  }
  return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, v.value]));
}

/** Read one output, failing with the root's name rather than `undefined` leaking into a later call. */
export function requireOutput<T>(outputs: Record<string, unknown>, key: string, root: TerraformRoot): T {
  const value = outputs[key];
  if (value === undefined || value === null) {
    throw new Error(`infra/${root}: expected output '${key}' but it was absent.`);
  }
  return value as T;
}
