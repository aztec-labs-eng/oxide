import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';

/**
 * One SIPA generation: the deposit factory, its implementation and the deposit subsidies that a deployment used
 * together. A deployment can replace these contracts in place. An address keeps the generation that it was derived
 * from, so a sweep must use the contracts of that generation. The broadcaster finds the generation of a SIPA by
 * computing its address from each generation. It accepts a subsidy only when the chain confirms that the subsidy
 * serves the factory, the payout token and the portal of the sweep. Thus an extra subsidy is safe, but a list that
 * drops a generation leaves the addresses of that generation unswept.
 */
export interface SipaGeneration {
  depositSIPAFactory: EthAddress;
  depositImplementation: EthAddress;
  depositSubsidies: EthAddress[];
}

type Json = Record<string, unknown>;

const addressPattern = /^0x[0-9a-fA-F]{40}$/;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads an optional address field. An absent or empty field is undefined. A field that is not an address fails. */
function addressField(value: Json, name: string, where: string): EthAddress | undefined {
  const field = value[name];
  if (field === undefined || field === null || field === '') {
    return undefined;
  }
  if (typeof field !== 'string' || !addressPattern.test(field)) {
    throw new Error(`${where}.${name} is not an address: ${JSON.stringify(field)}`);
  }
  return EthAddress.fromString(field);
}

function objectArray(value: unknown, where: string): Json[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`${where} is not an array`);
  }
  return value.map((item, index) => {
    if (!isObject(item)) {
      throw new Error(`${where}[${index}] is not an object`);
    }
    return item;
  });
}

/** The SIPA contracts of a deployment at one point in its history. Bridges are keyed by bridge ID. */
interface DeploymentState {
  depositSIPAFactory?: EthAddress;
  depositImplementation?: EthAddress;
  subsidies: Map<string, EthAddress>;
  /** Subsidies of revision bridges that have no bridge ID, so they cannot replace a known bridge. */
  unplacedSubsidies: EthAddress[];
}

/** Applies the fields that an entry or a revision holds. A revision holds only the values that changed. */
function apply(state: DeploymentState, value: Json, where: string): void {
  if ('depositSIPAFactory' in value) {
    state.depositSIPAFactory = addressField(value, 'depositSIPAFactory', where);
  }
  if ('depositSIPAImplementation' in value) {
    state.depositImplementation = addressField(value, 'depositSIPAImplementation', where);
  }
  objectArray(value.bridges, `${where}.bridges`).forEach((bridge, index) => {
    if (!('depositSubsidy' in bridge)) {
      return;
    }
    const subsidy = addressField(bridge, 'depositSubsidy', `${where}.bridges[${index}]`);
    if (typeof bridge.bridgeId === 'string') {
      if (subsidy) {
        state.subsidies.set(bridge.bridgeId, subsidy);
      } else {
        state.subsidies.delete(bridge.bridgeId);
      }
    } else if (subsidy) {
      state.unplacedSubsidies.push(subsidy);
    }
  });
}

function generationOf(state: DeploymentState): SipaGeneration | undefined {
  if (!state.depositSIPAFactory || state.depositSIPAFactory.isZero() || !state.depositImplementation) {
    return undefined;
  }
  return {
    depositSIPAFactory: state.depositSIPAFactory,
    depositImplementation: state.depositImplementation,
    depositSubsidies: [...state.subsidies.values(), ...state.unplacedSubsidies].filter(subsidy => !subsidy.isZero()),
  };
}

/**
 * The SIPA generations that an environment deployment manifest lists for `chainId`. Each deployment gives its current
 * generation, then one generation for each revision, from the newest to the oldest: a revision holds the values that
 * the next publication replaced, so applying the revisions backwards over the entry rebuilds the earlier generations.
 * A value that a later publication added is not in any revision, so an earlier generation keeps it. That can add a
 * subsidy of a later generation, which the chain check rejects, but it cannot change a factory or an implementation.
 */
export function parseManifestGenerations(value: unknown, chainId: bigint): SipaGeneration[] {
  if (!isObject(value)) {
    throw new Error('deployment manifest is not an object');
  }
  if (value.schemaVersion !== '5') {
    throw new Error(`deployment manifest has unsupported schemaVersion ${JSON.stringify(value.schemaVersion)}`);
  }
  if (!Array.isArray(value.deployments)) {
    throw new Error('deployment manifest has no deployments array');
  }
  const generations: SipaGeneration[] = [];
  objectArray(value.deployments, 'deployments').forEach((deployment, index) => {
    const where = `deployments[${index}]`;
    if (String(deployment.chainId) !== chainId.toString()) {
      return;
    }
    const state: DeploymentState = { subsidies: new Map(), unplacedSubsidies: [] };
    apply(state, deployment, where);
    const add = () => {
      const generation = generationOf(state);
      if (generation) {
        generations.push(generation);
      }
    };
    add();
    const revisions = objectArray(deployment.revisions, `${where}.revisions`);
    for (let revision = revisions.length - 1; revision >= 0; revision--) {
      apply(state, revisions[revision], `${where}.revisions[${revision}]`);
      add();
    }
  });
  return mergeGenerations(generations);
}

/**
 * Merges generations with the same factory and implementation, and keeps the first position of each. The subsidies
 * of a merged generation keep their order, earlier lists first.
 */
export function mergeGenerations(...lists: SipaGeneration[][]): SipaGeneration[] {
  const merged: SipaGeneration[] = [];
  for (const generation of lists.flat()) {
    const known = merged.find(
      candidate =>
        candidate.depositSIPAFactory.equals(generation.depositSIPAFactory) &&
        candidate.depositImplementation.equals(generation.depositImplementation),
    );
    if (!known) {
      merged.push({ ...generation, depositSubsidies: [] });
    }
    const target = known ?? merged[merged.length - 1];
    for (const subsidy of generation.depositSubsidies) {
      if (!target.depositSubsidies.some(existing => existing.equals(subsidy))) {
        target.depositSubsidies.push(subsidy);
      }
    }
  }
  return merged;
}

export interface ManifestGenerationsOptions {
  fetchFn?: typeof fetch;
  now?: () => number;
  /** Read the manifest again when the cached copy is older than this. */
  maxAgeMs?: number;
  /** A refresh on request reads the manifest only when the cached copy is older than this. After a failed read, no
   *  read is tried again before this time. */
  minRefreshMs?: number;
  /** The longest time that one read of the manifest, body included, can take. */
  timeoutMs?: number;
}

/**
 * Reads the SIPA generations from the environment deployment manifest and keeps the last good copy. The deployer
 * publishes the manifest after it deploys a generation, so the caller requests a refresh when no candidate matches.
 * When a read fails, the last good copy stays in use. With no good copy, the read fails.
 */
export class ManifestSipaGenerations {
  private readonly log = createLogger('oxide:resolver:sipa-generations');
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #maxAgeMs: number;
  readonly #minRefreshMs: number;
  readonly #timeoutMs: number;
  #cached?: { at: number; chainId: bigint; generations: SipaGeneration[] };
  #lastFailure?: { at: number; chainId: bigint; error: string };

  constructor(
    private readonly url: string,
    options: ManifestGenerationsOptions = {},
  ) {
    this.#fetch = options.fetchFn ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#maxAgeMs = options.maxAgeMs ?? 5 * 60_000;
    this.#minRefreshMs = options.minRefreshMs ?? 30_000;
    this.#timeoutMs = options.timeoutMs ?? 10_000;
  }

  async get(chainId: bigint, refresh = false): Promise<SipaGeneration[]> {
    const now = this.#now();
    const cached = this.#cached?.chainId === chainId ? this.#cached : undefined;
    const age = cached ? now - cached.at : Infinity;
    const failure = this.#lastFailure?.chainId === chainId ? this.#lastFailure : undefined;
    const recentFailure = failure !== undefined && now - failure.at < this.#minRefreshMs;
    if (cached && (age < (refresh ? this.#minRefreshMs : this.#maxAgeMs) || recentFailure)) {
      return cached.generations;
    }
    if (recentFailure) {
      throw new Error(`cannot read the SIPA generations from deployment manifest ${this.url}: ${failure.error}`);
    }
    try {
      const generations = parseManifestGenerations(await this.#read(), chainId);
      this.#cached = { at: this.#now(), chainId, generations };
      this.#lastFailure = undefined;
      return generations;
    } catch (err) {
      this.#lastFailure = { at: this.#now(), chainId, error: String(err) };
      if (!cached) {
        throw new Error(`cannot read the SIPA generations from deployment manifest ${this.url}: ${String(err)}`);
      }
      this.log.warn(`deployment manifest ${this.url} read failed; the last good copy stays in use: ${String(err)}`);
      return cached.generations;
    }
  }

  /** Reads the manifest. The timeout also covers the body. */
  async #read(): Promise<unknown> {
    const response = await this.#fetch(this.url, { cache: 'no-store', signal: AbortSignal.timeout(this.#timeoutMs) });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return response.json();
  }
}
