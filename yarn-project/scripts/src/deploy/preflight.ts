import {
  type StepPreconditions,
  evaluatePreconditions,
  formatPreconditionResults,
} from '@oxide/deploy-lib/preconditions.js';

export async function preflight(
  entries: readonly StepPreconditions[],
  selected: readonly string[],
  opts: { plan?: boolean; log: (msg: string) => void },
): Promise<void> {
  if (entries.length === 0) {
    return;
  }
  const results = await evaluatePreconditions(entries, selected);
  opts.log('\n════════ preflight ════════');
  for (const line of formatPreconditionResults(results)) {
    opts.log(line);
  }
  const failed = results.filter(r => r.status === 'failed');
  if (failed.length === 0) {
    return;
  }
  const summary = `${failed.length} of ${results.length} preconditions failed.`;
  if (opts.plan) {
    opts.log(`${summary} Planning anyway.`);
    return;
  }
  throw new Error(`${summary} Nothing was run.`);
}
