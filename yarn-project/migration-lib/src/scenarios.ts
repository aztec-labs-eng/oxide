// The scenarios that the migration tests require of every source. The list comes from the source entry alone (its
// kind and its portals), never from what a runner reports or what a scenario produces, so a scenario that does not run
// fails the migration tests instead of shrinking them.
import type { MigrationKind, ReadPath, RecoveryKind } from './protocol.js';
import type { SourceEntry } from './source_list.js';

/** One recovery of one portal's funds, from seed to a spend of the recovered funds on the destination. */
export interface RequiredScenario {
  /** `<portal>-<name>`, unique in a source. */
  id: string;
  portal: string;
  recovery: RecoveryKind;
  /** For a frozen-notes recovery: how many notes hold the amount. More than ten need more than one proof. */
  notes?: number;
  /** What the source user holds before the migration, in the underlying's base units. */
  amount: bigint;
  /** What the user pays the relayer that runs the recovery on L1. */
  relayerTip: bigint;
  /**
   * The destination SIPA that the recovery pays. A deposit SIPA by default. An update-metadata SIPA also rewrites the
   * user's name record, as every named user does at the cutover.
   */
  sipa?: 'update-metadata';
  /** Run the scenario only for the source's first portal. */
  firstPortalOnly?: boolean;
  /** The read paths that run this scenario. All of them when it is not set. */
  readPaths?: readonly ReadPath[];
}

/** How many notes hold the amount of `scenario`. One unless the scenario names a count. */
export function noteCount(scenario: Pick<RequiredScenario, 'notes'>): number {
  return scenario.notes ?? 1;
}

/**
 * The read paths of the frozen chain that the migration tests run for every source, each in its own run. The live
 * node is the launch path, so it runs every scenario for every portal. The snapshot run checks the second read path
 * with only the first portal.
 */
export const READ_PATH_RUNS: readonly { readFrom: ReadPath; portals: 'all' | 'first' }[] = [
  { readFrom: 'live-node', portals: 'all' },
  { readFrom: 'snapshot', portals: 'first' },
];

/**
 * The read paths that a run tests. With no filter, a run tests every read path. A filter is for local runs and CI
 * shards. A read path that the migration tests do not have fails, so a typo never turns into a run that tests nothing.
 */
export function selectReadPathRuns(filter: string | undefined): typeof READ_PATH_RUNS {
  if (filter === undefined || filter === '') {
    return READ_PATH_RUNS;
  }
  const readPaths = filter.split(',').map(readFrom => readFrom.trim());
  return readPaths.map(readFrom => {
    const run = READ_PATH_RUNS.find(r => r.readFrom === readFrom);
    if (!run) {
      throw new Error(
        `The migration tests have no read path ${readFrom}. They have: ${READ_PATH_RUNS.map(r => r.readFrom).join(', ')}`,
      );
    }
    return run;
  });
}

/**
 * The recovery flows of each migration kind, with distinct amounts so that a mixed-up payout cannot match. Each
 * amount stays under the per-transaction deposit cap of every source version (about 2,000 tokens on Aztec v5).
 */
export type RecoveryCatalog = Record<
  MigrationKind,
  readonly (Omit<RequiredScenario, 'id' | 'portal'> & { name: string })[]
>;

const E18 = 10n ** 18n;

export const RECOVERIES: RecoveryCatalog = {
  'inter-rollup': [
    { name: 'frozen-notes', recovery: 'frozen-notes', amount: 1_500n * E18, relayerTip: 20n * E18, notes: 1 },
    // Eleven notes: one more than a frozen-notes proof holds, so the recovery takes two proofs.
    {
      name: 'frozen-notes-two-proofs',
      recovery: 'frozen-notes',
      amount: 1_100n * E18,
      relayerTip: 24n * E18,
      notes: 11,
      firstPortalOnly: true,
      readPaths: ['live-node'],
    },
    { name: 'frozen-deposit', recovery: 'frozen-deposit', amount: 1_200n * E18, relayerTip: 21n * E18 },
    { name: 'unprocessed-deposit', recovery: 'unprocessed-deposit', amount: 900n * E18, relayerTip: 22n * E18 },
    { name: 'withdrawal', recovery: 'withdrawal', amount: 700n * E18, relayerTip: 23n * E18 },
    {
      name: 'frozen-notes-metadata-sipa',
      recovery: 'frozen-notes',
      amount: 1_300n * E18,
      relayerTip: 25n * E18,
      notes: 1,
      sipa: 'update-metadata',
      firstPortalOnly: true,
      readPaths: ['live-node'],
    },
  ],
  'intra-rollup': [],
};

/**
 * The catalog rows of `readFrom` for the portals that its run covers. The catalog is a parameter only for tests.
 */
export function requiredScenarios(
  source: Pick<SourceEntry, 'kind' | 'portals'>,
  readFrom: ReadPath,
  catalog: RecoveryCatalog = RECOVERIES,
): RequiredScenario[] {
  const recoveries = catalog[source.kind].filter(r => r.readPaths?.includes(readFrom) ?? true);
  if (recoveries.length === 0) {
    throw new Error(
      `The migration tests define no required scenarios for ${source.kind} sources that read from ${readFrom}`,
    );
  }
  const run = READ_PATH_RUNS.find(r => r.readFrom === readFrom)!;
  const portals = run.portals === 'all' ? source.portals : source.portals.slice(0, 1);
  return portals.flatMap(portal =>
    recoveries
      .filter(r => !r.firstPortalOnly || portal === source.portals[0])
      .map(({ name, ...r }) => ({ id: `${portal}-${name}`, portal, ...r })),
  );
}

/**
 * Records which required scenarios completed. `assertComplete` fails unless every required scenario, and no other,
 * completed.
 */
export class ScenarioChecklist {
  private readonly completed = new Set<string>();

  constructor(private readonly required: readonly RequiredScenario[]) {}

  complete(id: string): void {
    if (!this.required.some(s => s.id === id)) {
      throw new Error(`Scenario ${id} is not a required scenario`);
    }
    if (this.completed.has(id)) {
      throw new Error(`Scenario ${id} completed twice`);
    }
    this.completed.add(id);
  }

  assertComplete(): void {
    const missing = this.required.filter(s => !this.completed.has(s.id)).map(s => s.id);
    if (missing.length > 0) {
      throw new Error(`Required scenarios did not complete: ${missing.join(', ')}`);
    }
  }
}
