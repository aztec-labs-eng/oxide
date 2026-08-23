export interface Precondition {
  name: string;
  producedBy?: string;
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
  detail?: string;
}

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

function unmet(p: Precondition): 'failed' | 'warn' {
  return p.severity === 'advisory' ? 'warn' : 'failed';
}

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
