/** The Noir part of the index: the entrypoints of the measured contracts. */
export interface L2Index {
  contracts: L2Contract[];
  units: L2Unit[];
  /** The suites that start no Aztec node, so they have no L2 data. */
  notApplicable: string[];
}

/** One measured Noir contract. */
export interface L2Contract {
  name: string;
  /** The compiled artifact. Its `debug_symbols` and `file_map` can give line coverage later. */
  artifact: string;
  /** The class id of the artifact, which the node reports for each deployed instance. */
  classId: string;
  /** Public function name by selector, for the calldata of enqueued public calls. */
  publicSelectors: Record<string, string>;
}

/** One entrypoint of a measured contract. */
export interface L2Unit {
  /** `noir:<Contract>.<function>`. */
  id: string;
  contract: string;
  name: string;
  kind: 'private' | 'public' | 'utility';
  /** False for public view functions, which the suites only simulate. */
  gated: boolean;
}

/** Which entrypoints a shard reached. */
export interface L2Hits {
  indexHash: string;
  units: string[];
}

/** What the L2 collector of one shard did. */
export interface L2Meta {
  /** True when the public calls were resolved while the node still ran. */
  complete: boolean;
  /** Transactions sent to the node. */
  txsSent: number;
  /** Mined transactions whose execution succeeded, so their enqueued public calls count. */
  txsCounted: number;
  /** Transactions that were not mined, or whose execution reverted. Their public calls do not count. */
  txsNotCounted: number;
  /** Enqueued public calls to a contract class or selector that the index does not know. Information only. */
  unknownCalls: number;
  errors: string[];
}
