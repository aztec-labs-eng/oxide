// The scenarios that the migration tests require of every source. The list comes from the source entry alone (its
// kind and its portals), never from what a runner reports or what a scenario produces, so a scenario that does not run
// fails the migration tests instead of shrinking them.
import type { MigrationKind, RecoveryKind } from './protocol.js';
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
}

/** How many notes hold the amount of `scenario`. One unless the scenario names a count. */
export function noteCount(scenario: Pick<RequiredScenario, 'notes'>): number {
  return scenario.notes ?? 1;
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
    },
  ],
  'intra-rollup': [],
};

/** Every catalog row for each portal of `source`. The catalog is a parameter only for tests. */
export function requiredScenarios(
  source: Pick<SourceEntry, 'kind' | 'portals'>,
  catalog: RecoveryCatalog = RECOVERIES,
): RequiredScenario[] {
  const recoveries = catalog[source.kind];
  if (recoveries.length === 0) {
    throw new Error(`The migration tests define no required scenarios for ${source.kind} sources yet`);
  }
  return source.portals.flatMap(portal =>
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
