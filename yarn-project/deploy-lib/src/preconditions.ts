/**
 * Preflight: the conditions a step needs before it runs, declared so they can all be evaluated up front and
 * reported together instead of one restart at a time.
 */

/** One named condition. `check` resolves to undefined when it holds, or to the reason it does not. */
export interface Precondition {
  name: string;
  /** Set when an earlier step in the same run produces what this reads. Preflight skips it when that step is
   *  also selected, because it cannot hold yet and the step's own inline check still catches it at runtime. */
  producedBy?: string;
  /** `advisory` reports and never blocks — for a condition the step legitimately runs without, like a relayer
   *  that starts unfunded and idles. Defaults to `blocking`. */
  severity?: 'blocking' | 'advisory';
  check(): Promise<string | undefined>;
}

export interface StepPreconditions {
  step: string;
  preconditions: readonly Precondition[];
}

export interface PreconditionResult {
  step: string;
  name: string;
  status: 'ok' | 'failed' | 'warn' | 'skipped';
  /** Why it failed, or which step will produce it. */
  detail?: string;
}

/**
 * Evaluate every condition concurrently and return one result each. Never throws: a check that throws is a
 * failure with its message, so one broken check cannot hide the others.
 */
export function evaluatePreconditions(
  entries: readonly StepPreconditions[],
  selectedSteps: readonly string[],
): Promise<PreconditionResult[]> {
  const selected = new Set(selectedSteps);
  return Promise.all(
    entries.flatMap(entry =>
      entry.preconditions.map(async (p): Promise<PreconditionResult> => {
        if (p.producedBy && selected.has(p.producedBy)) {
          return { step: entry.step, name: p.name, status: 'skipped', detail: `produced by ${p.producedBy}` };
        }
        try {
          const reason = await p.check();
          return reason === undefined
            ? { step: entry.step, name: p.name, status: 'ok' }
            : { step: entry.step, name: p.name, status: unmet(p), detail: reason };
        } catch (err) {
          return {
            step: entry.step,
            name: p.name,
            status: unmet(p),
            detail: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    ),
  );
}

/** What an unmet condition means for the run. */
function unmet(p: Precondition): 'failed' | 'warn' {
  return p.severity === 'advisory' ? 'warn' : 'failed';
}

/** Render the results as aligned lines, most useful first: failures, warnings, skips, then passes. */
export function formatPreconditionResults(results: readonly PreconditionResult[]): string[] {
  const rank = { failed: 0, warn: 1, skipped: 2, ok: 3 } as const;
  const width = Math.max(0, ...results.map(r => r.step.length));
  return [...results]
    .sort((a, b) => rank[a.status] - rank[b.status] || a.step.localeCompare(b.step) || a.name.localeCompare(b.name))
    .map(r => {
      const label = { failed: 'FAIL', warn: 'warn', skipped: 'skip', ok: 'ok  ' }[r.status];
      return `  ${label}  ${r.step.padEnd(width)}  ${r.name}${r.detail ? ` — ${r.detail}` : ''}`;
    });
}
