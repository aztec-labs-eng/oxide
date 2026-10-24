// The scenarios that the migration tests require of every source. The list comes from the source entry alone (its
// kind and its portals), never from what a runner reports or what a scenario produces, so a scenario that does not run
// fails the migration tests instead of shrinking them.
import {
  type MigrationKind,
  PROTOCOL_VERSION,
  type ProtocolVersion,
  type RecoveryKind,
  isSupportedVersion,
} from './protocol.js';
import type { SourceEntry } from './source_list.js';

/**
 * How the recovered funds reach the destination. `sipa`: the recovery pays a destination SIPA through the plain
 * withdrawal executor, and the relayer sweeps the SIPA into the destination portal. `direct`: the recovery names the
 * destination's `MigrationExecutor`, which deposits into the destination portal in the same L1 transaction, and the
 * destination's migration subsidy pays the relayer.
 */
export type MigrationPath = 'sipa' | 'direct';

/** The lowest protocol version whose runner can build a recovery on each path. */
export const MIN_PROTOCOL: Record<MigrationPath, number> = { sipa: 1, direct: 2 };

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
  /**
   * How the funds reach the destination. `sipa` by default. A source gets a `direct` row only when its runner speaks a
   * protocol that can build it (`MIN_PROTOCOL`).
   */
  migration?: MigrationPath;
  /**
   * `user-op`: before the refund, the user also rewrites the name record with one zero-fee user operation that the
   * account's passkey signs. The record operation pays nothing.
   */
  record?: 'user-op';
}

/** How the funds of `scenario` reach the destination. */
export function migrationPath(scenario: Pick<RequiredScenario, 'migration'>): MigrationPath {
  return scenario.migration ?? 'sipa';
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
    // Direct migrations through the destination's `MigrationExecutor`. The migration subsidy pays the relayer, so the
    // user pays no tip. Every migration subsidy pays in the first portal's underlying, as the production sUSDS subsidy
    // pays in DAI. A direct row of a later portal therefore migrates one asset while its subsidy pays in another.
    {
      name: 'frozen-notes-direct',
      recovery: 'frozen-notes',
      amount: 1_000n * E18,
      relayerTip: 0n,
      notes: 1,
      migration: 'direct',
      firstPortalOnly: true,
    },
    {
      name: 'frozen-deposit-direct',
      recovery: 'frozen-deposit',
      amount: 800n * E18,
      relayerTip: 0n,
      migration: 'direct',
    },
    // A named user rewrites the name record first, then migrates the funds directly. Neither step pays a tip.
    {
      name: 'frozen-notes-direct-record',
      recovery: 'frozen-notes',
      amount: 1_400n * E18,
      relayerTip: 0n,
      notes: 1,
      migration: 'direct',
      record: 'user-op',
      firstPortalOnly: true,
    },
  ],
  'intra-rollup': [],
};

/**
 * The protocol version that the runner of `source` speaks: the pinned version, or for the current-code source, the
 * newest version. The host sends every request to the runner in this version.
 */
export function sourceProtocol(
  source: Pick<SourceEntry, 'kind'> & ({ protocol: number } | { fromCheckout: true }),
): ProtocolVersion {
  const protocol = 'fromCheckout' in source ? PROTOCOL_VERSION : source.protocol;
  if (!isSupportedVersion(protocol)) {
    throw new Error(`The source speaks protocol ${protocol}, which this side does not speak`);
  }
  return protocol;
}

/**
 * Every catalog row for each portal of `source` that its protocol can run. A pinned source gets the rows of its pinned
 * protocol, so a row that needs a later protocol does not apply to it. The catalog is a parameter only for tests.
 */
export function requiredScenarios(
  source: Pick<SourceEntry, 'kind' | 'portals'> & ({ protocol: number } | { fromCheckout: true }),
  catalog: RecoveryCatalog = RECOVERIES,
): RequiredScenario[] {
  const recoveries = catalog[source.kind];
  if (recoveries.length === 0) {
    throw new Error(`The migration tests define no required scenarios for ${source.kind} sources yet`);
  }
  const protocol = sourceProtocol(source);
  return source.portals.flatMap(portal =>
    recoveries
      .filter(r => !r.firstPortalOnly || portal === source.portals[0])
      .filter(r => MIN_PROTOCOL[migrationPath(r)] <= protocol)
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
