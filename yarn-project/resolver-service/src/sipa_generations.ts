import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';

/**
 * The contracts of the SIPA generations that the resolver can have issued an address from. A deployment can replace
 * its SIPA factory, its deposit implementation and its deposit subsidies in place. An address keeps the generation it
 * was derived from, so a sweep must use the contracts of that generation. The broadcaster finds the factory and the
 * implementation of a SIPA by predicting its address from each pair, and it accepts a subsidy only when the chain
 * confirms that the subsidy is bound to that factory, payout token and portal. Thus a candidate list that is too wide
 * is safe, but a list that drops a generation leaves the addresses of that generation unswept.
 */
export interface SipaCandidates {
  sipaFactories: EthAddress[];
  depositImplementations: EthAddress[];
  depositSubsidies: EthAddress[];
}

export const NO_CANDIDATES: SipaCandidates = { sipaFactories: [], depositImplementations: [], depositSubsidies: [] };

type Json = Record<string, unknown>;

const addressPattern = /^0x[0-9a-fA-F]{40}$/;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Adds each address once, in the order of first occurrence. Leaves out the zero address. */
function addUnique(list: EthAddress[], address: EthAddress): void {
  if (!address.isZero() && !list.some(known => known.equals(address))) {
    list.push(address);
  }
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

/** Adds the SIPA contracts of one deployment entry or one of its revisions. A revision holds only the values that
 *  changed, so a field that it does not hold is absent and is skipped. */
function addContracts(candidates: SipaCandidates, value: Json, where: string): void {
  const factory = addressField(value, 'sipaFactory', where);
  if (factory) {
    addUnique(candidates.sipaFactories, factory);
  }
  const implementation = addressField(value, 'depositSIPAImplementation', where);
  if (implementation) {
    addUnique(candidates.depositImplementations, implementation);
  }
  const bridges = value.bridges;
  if (bridges === undefined) {
    return;
  }
  if (!Array.isArray(bridges)) {
    throw new Error(`${where}.bridges is not an array`);
  }
  bridges.forEach((bridge, index) => {
    if (!isObject(bridge)) {
      throw new Error(`${where}.bridges[${index}] is not an object`);
    }
    const subsidy = addressField(bridge, 'depositSubsidy', `${where}.bridges[${index}]`);
    if (subsidy) {
      addUnique(candidates.depositSubsidies, subsidy);
    }
  });
}

/**
 * The SIPA contracts that an environment deployment manifest lists for `chainId`: the current values of each
 * deployment and the values that its `revisions` keep. The order is current values first, then revisions from the
 * newest to the oldest.
 */
export function parseManifestCandidates(value: unknown, chainId: bigint): SipaCandidates {
  if (!isObject(value)) {
    throw new Error('deployment manifest is not an object');
  }
  if (value.schemaVersion !== '5') {
    throw new Error(`deployment manifest has unsupported schemaVersion ${JSON.stringify(value.schemaVersion)}`);
  }
  const deployments = value.deployments;
  if (!Array.isArray(deployments)) {
    throw new Error('deployment manifest has no deployments array');
  }
  const candidates: SipaCandidates = { sipaFactories: [], depositImplementations: [], depositSubsidies: [] };
  const revisions: { value: Json; where: string }[] = [];
  deployments.forEach((deployment, index) => {
    const where = `deployments[${index}]`;
    if (!isObject(deployment)) {
      throw new Error(`${where} is not an object`);
    }
    if (String(deployment.chainId) !== chainId.toString()) {
      return;
    }
    addContracts(candidates, deployment, where);
    const history = deployment.revisions ?? [];
    if (!Array.isArray(history)) {
      throw new Error(`${where}.revisions is not an array`);
    }
    history.forEach((revision, revisionIndex) => {
      if (!isObject(revision)) {
        throw new Error(`${where}.revisions[${revisionIndex}] is not an object`);
      }
      revisions.push({ value: revision, where: `${where}.revisions[${revisionIndex}]` });
    });
  });
  // Revisions are oldest first in each deployment. A newer subsidy is a better guess when two serve the same bridge.
  for (const revision of revisions.reverse()) {
    addContracts(candidates, revision.value, revision.where);
  }
  return candidates;
}

/** Merges candidate lists. The earlier lists come first. */
export function mergeCandidates(...lists: SipaCandidates[]): SipaCandidates {
  const merged: SipaCandidates = { sipaFactories: [], depositImplementations: [], depositSubsidies: [] };
  for (const list of lists) {
    list.sipaFactories.forEach(address => addUnique(merged.sipaFactories, address));
    list.depositImplementations.forEach(address => addUnique(merged.depositImplementations, address));
    list.depositSubsidies.forEach(address => addUnique(merged.depositSubsidies, address));
  }
  return merged;
}

export interface ManifestCandidatesOptions {
  fetchFn?: typeof fetch;
  now?: () => number;
  /** Read the manifest again when the cached copy is older than this. */
  maxAgeMs?: number;
  /** A refresh on request reads the manifest only when the cached copy is older than this. */
  minRefreshMs?: number;
}

/**
 * Reads the SIPA candidates from the environment deployment manifest and keeps the last good copy. The deployer
 * publishes the manifest after it deploys a generation, so the caller requests a refresh when no candidate matches.
 * When a read fails, the last good copy stays in use. With no good copy, the read fails.
 */
export class ManifestSipaCandidates {
  private readonly log = createLogger('oxide:resolver:sipa-generations');
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #maxAgeMs: number;
  readonly #minRefreshMs: number;
  #cached?: { at: number; chainId: bigint; candidates: SipaCandidates };

  constructor(
    private readonly url: string,
    options: ManifestCandidatesOptions = {},
  ) {
    this.#fetch = options.fetchFn ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#maxAgeMs = options.maxAgeMs ?? 5 * 60_000;
    this.#minRefreshMs = options.minRefreshMs ?? 30_000;
  }

  async get(chainId: bigint, refresh = false): Promise<SipaCandidates> {
    const cached = this.#cached;
    const age = cached ? this.#now() - cached.at : Infinity;
    const fresh = cached?.chainId === chainId && age < (refresh ? this.#minRefreshMs : this.#maxAgeMs);
    if (cached && fresh) {
      return cached.candidates;
    }
    try {
      const candidates = parseManifestCandidates(await this.#read(), chainId);
      this.#cached = { at: this.#now(), chainId, candidates };
      return candidates;
    } catch (err) {
      if (cached?.chainId !== chainId) {
        throw new Error(`cannot read the SIPA generations from deployment manifest ${this.url}: ${String(err)}`);
      }
      this.log.warn(`deployment manifest ${this.url} read failed; the last good copy stays in use: ${String(err)}`);
      return cached.candidates;
    }
  }

  async #read(): Promise<unknown> {
    const response = await this.#fetch(this.url, { cache: 'no-store' });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return response.json();
  }
}
