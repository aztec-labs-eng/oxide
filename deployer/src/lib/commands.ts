import { type SpawnSyncReturns, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const hex40 = /^[a-f0-9]{40}$/;
export const hex64 = /^[a-f0-9]{64}$/;
export const hex96 = /^[a-fA-F0-9]{96}$/;
export const address = /^0x[a-fA-F0-9]{40}$/;
export const bytes32 = /^0x[a-fA-F0-9]{64}$/;

export function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// The count and the total duration of the subprocesses of this process, by program and subcommand. The key has no
// later argument, because an argument can be an RPC URL or a key.
export const subprocesses: Record<string, { count: number; ms: number }> = {};

// `toStderr` shows the child's output without mixing it into this command's stdout, which callers may capture.
export function run(
  command: string,
  args: string[],
  options: { cwd?: string; inherit?: boolean; toStderr?: boolean; allowFailure?: boolean; maxBuffer?: number } = {},
): SpawnSyncReturns<string> {
  const started = Date.now();
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? root,
    encoding: 'utf8',
    stdio: options.toStderr ? ['inherit', 2, 2] : options.inherit ? 'inherit' : 'pipe',
    maxBuffer: options.maxBuffer ?? 1024 * 1024,
  });
  const total = (subprocesses[`${command} ${args[0] ?? ''}`.trim()] ??= { count: 0, ms: 0 });
  total.count += 1;
  total.ms += Date.now() - started;
  if (!options.allowFailure && (result.error || result.status !== 0)) {
    throw new Error(
      `${command} ${args[0] ?? ''} failed: ${result.error?.message ?? result.stderr?.trim() ?? result.status}`,
    );
  }
  return result;
}

export function noArgs(args: string[], command: string): void {
  requireValue(args.length === 0, `usage: ${command}`);
}

export function buildRun(command: string, args: string[], cwd = root): void {
  console.error(`$ ${command} ${args.join(' ')}`);
  run(command, args, { cwd, inherit: true });
}

export function output(command: string, args: string[], cwd = root): string {
  return run(command, args, { cwd }).stdout.trim();
}

export function cleanCommit(): string {
  requireValue(
    !output('git', ['status', '--porcelain', '--untracked-files=all']),
    'publish from a clean, committed source tree',
  );
  const commit = output('git', ['rev-parse', 'HEAD']);
  requireValue(hex40.test(commit), 'cannot read source commit');
  return commit;
}

export function parseJson(bytes: Buffer | string, name: string): unknown {
  try {
    return JSON.parse(bytes.toString()) as unknown;
  } catch {
    throw new Error(`invalid JSON in ${name}`);
  }
}

export function record(value: unknown, name: string): Record<string, unknown> {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), `${name} must be an object`);
  return value as Record<string, unknown>;
}

export function stringField(value: unknown, name: string, pattern?: RegExp): string {
  requireValue(typeof value === 'string' && (!pattern || pattern.test(value)), `invalid ${name}`);
  return value;
}

// Fails unless `file` is inside the repository and gitignored, so a run's output can never be committed.
export function requireIgnoredOutput(file: string, what = 'output'): string {
  const resolved = path.resolve(file);
  requireValue(resolved.startsWith(`${root}${path.sep}`), `${what} must be inside the repository`);
  const ignored = run('git', ['check-ignore', '-q', '--', resolved], { allowFailure: true });
  requireValue(ignored.status === 0, `${what} must be in a gitignored directory`);
  return resolved;
}
