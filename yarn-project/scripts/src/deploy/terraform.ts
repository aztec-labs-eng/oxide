import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const WRAPPER = path.join(REPO_ROOT, 'deploy', 'util', 'terraform.sh');

export type TerraformRoot = 'protocol' | 'relayer' | 'resolver';
export type TerraformAction = 'apply' | 'plan' | 'destroy';

export interface TerraformRun {
  root: TerraformRoot;
  env: string;
  version?: string;
  action?: TerraformAction;
  vars: Record<string, unknown>;
  /** Deliberate recovery-only targeting. Normal deploys always leave this absent. */
  targets?: string[];
}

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
        ENV_NAME: run.env,
        ...(run.version ? { VERSION: run.version } : {}),
        ...(run.targets?.length ? { TF_TARGETS: run.targets.join(',') } : {}),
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
  const start = stdout.indexOf('{');
  const document = start === -1 ? '' : stdout.slice(start).trim();
  let parsed: Record<string, OutputEntry>;
  try {
    parsed = JSON.parse(document) as Record<string, OutputEntry>;
  } catch {
    throw new Error(
      `infra/${root}: terraform emitted no outputs JSON (got ${stdout.length} bytes of stdout, ` +
        `starting: ${stdout.slice(0, 200)})`,
    );
  }
  return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, v.value]));
}

export function requireOutput<T>(outputs: Record<string, unknown>, key: string, root: TerraformRoot): T {
  const value = outputs[key];
  if (value === undefined || value === null) {
    throw new Error(`infra/${root}: expected output '${key}' but it was absent.`);
  }
  return value as T;
}
