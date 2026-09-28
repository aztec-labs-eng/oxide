/**
 * The format of the index. Change it with every change to the index format: the index CLI rebuilds an index of
 * another format, and the merge rejects one. The merge keeps its own copy in `src/merge/merge.mjs`.
 */
export const INDEX_VERSION = 3;

/**
 * The L1 index: everything the collector and the merge need from one forge build, in a compact file that the build
 * writes once. Paths are relative to the repository root.
 */
export interface L1Index {
  version: typeof INDEX_VERSION;
  /** sha256 of the content: everything except `hash` and `inputs`. It is the build identity of every shard. */
  hash: string;
  /** Hashes of the inputs, so the index CLI can skip a rebuild when nothing changed. */
  inputs: { forgeCache: string; config: string; externalProjects: string };
  /** The measured source files. Anchors and units refer to them by position. */
  files: string[];
  /**
   * The anchor universe. Each anchor is `[file, start, length, line, excluded]`: a source-map byte range in a measured
   * file, its 1-based start line, and 1 when the range constructs an error (a revert or the error of a `require`).
   */
  anchors: [number, number, number, number, 0 | 1][];
  units: L1Unit[];
  codes: L1Code[];
  /**
   * The last solc metadata of each creation object in the external projects (see `creationMetadata`). A create that
   * matches no artifact but carries one of them is external code, which the suites deploy on purpose.
   */
  externalTails: string[];
  /** Problems that make the index unusable, for example a measured file with no AST. */
  errors: string[];
}

/** A function, constructor, fallback, receive or modifier of a measured file. */
export interface L1Unit {
  /** `<path>:<Contract>.<name>(<types>)`, or `<path>:<name>(<types>)` for a free function. */
  id: string;
  file: number;
  contract?: string;
  name: string;
  kind: 'function' | 'constructor' | 'fallback' | 'receive' | 'modifier' | 'freeFunction';
  visibility: string;
  mutability?: string;
  startLine: number;
  endLine: number;
  /** False for external or public view and pure functions, which the suites mostly reach through eth_call. */
  gated: boolean;
  /** The 4-byte selector of an external or public function, as hex without `0x`. */
  selector?: string;
  /** The dispatcher entry points that run this unit, in all production code. */
  entries: number;
  /** True when the unit overrides a base function, so code outside the measured files can call it. */
  overrides: boolean;
  /**
   * The units whose code refers to this unit by name: calls, modifier uses and function pointers. The match is by
   * name, so it can list a unit that does not call this one; it never misses one.
   */
  callers: number[];
  /** Anchors inside the unit. */
  anchors: number[];
  /** Statements in the unit body, error constructions not counted. */
  statements: number;
  /** Statements that contain no anchor. */
  unmappedStatements: number;
}

/** One compiled contract: its code identities and, for production code, its pc-to-anchor maps. */
export interface L1Code {
  /** `<path>:<Contract>`. */
  artifact: string;
  /** True when the artifact comes from a production source, so its hits count. */
  contributor: boolean;
  /** The CBOR metadata of the runtime code, as the tracer reports it. */
  runtimeTail?: string;
  /**
   * Flat `[pc, value, pc, value, ...]` pairs of the runtime code. A value of 0 or more is an anchor, -1 is a structural
   * range, and -2 - u is the dispatcher entry point of unit u.
   */
  runtimePcs?: number[];
  /** The creation bytecode object, with link placeholders kept. */
  creation?: string;
  /** Flat `[pc, anchor, ...]` pairs of the creation code. */
  creationPcs?: number[];
}

/** Which anchors and dispatcher entries a shard reached. The merge reads one per shard. */
export interface L1Hits {
  indexHash: string;
  anchors: number[];
  /** The units whose dispatcher entry point ran. */
  entries: number[];
}

/** What one collector (one anvil) did. */
export interface L1CollectorMeta {
  id: string;
  rpcUrl: string;
  complete: boolean;
  fromBlock: number;
  toBlock: number;
  blocksTraced: number;
  txsSeen: number;
  txsTraced: number;
  /** Depth or frame-stack mismatches the tracer saw. Anything above zero means the trace cannot be trusted. */
  bad: number;
  /** Code addresses whose runtime matches no artifact and that are not clones. Information only. */
  unknownCode: number;
  /** Hits on structural ranges of measured files. Information only. */
  droppedHits: number;
  /** Clone creates, recognized by their template. */
  clones: number;
  ms: number;
  /** The five slowest traces, with the root call as `<to>:<selector>` and the execution gas of the root call. */
  slowestTxs: { hash: string; call: string; gasUsed: number; ms: number }[];
  errors: string[];
}

/** The L1 meta of one shard. */
export interface L1Meta {
  collectors: L1CollectorMeta[];
}
