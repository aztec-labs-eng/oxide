import type { L1IndexContent } from './l1/index_format.js';
import type { L2Index } from './l2/l2_format.js';

/**
 * The format of the index. Change it with every change to the index format: the index CLI rebuilds an index of
 * another format, and the merge rejects one. The merge keeps its own copy in `src/merge/merge.mjs`.
 */
export const INDEX_VERSION = 4;

/**
 * The index: everything the collectors and the merge need from one build, in a compact file that the build writes
 * once. Paths are relative to the repository root.
 */
export interface CoverageIndex extends L1IndexContent {
  version: typeof INDEX_VERSION;
  /** sha256 of the content: everything except `hash` and `inputs`. It is the build identity of every shard. */
  hash: string;
  /** Hashes of the inputs, so the index CLI can skip a rebuild when nothing changed. */
  inputs: { forgeCache: string; noirArtifacts: string; config: string; externalProjects: string };
  /** The Noir part, when the config names Noir artifacts. */
  l2?: L2Index;
}
