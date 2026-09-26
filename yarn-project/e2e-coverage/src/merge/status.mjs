/**
 * @typedef {import('../l1/index_format.js').L1IndexContent} L1IndexContent
 * @typedef {import('../l1/index_format.js').L1Unit} L1Unit
 * @typedef {import('../l2/l2_format.js').L2Index} L2Index
 * @typedef {'covered' | 'partial' | 'uncovered' | 'unmapped'} UnitStatus
 * @typedef {object} UnitReport
 * @property {string} id
 * @property {'l1' | 'l2'} layer
 * @property {string} file For a Noir entrypoint, the artifact.
 * @property {number} startLine 0 for a Noir entrypoint.
 * @property {number} startLine
 * @property {number} endLine
 * @property {boolean} gated
 * @property {UnitStatus | 'unknown'} status
 * @property {number[]} unreachedLines Lines of the anchors that did not run, error constructions not counted.
 * @property {number} statements
 * @property {number} unmappedStatements
 */

/** How bad each status is. `uncovered` and `unmapped` are equally bad. */
export const STATUS_ORDER = /** @type {const} */ ({ covered: 0, partial: 1, uncovered: 2, unmapped: 2 });

/** @type {readonly UnitStatus[]} */
export const STATUSES = ['covered', 'partial', 'uncovered', 'unmapped'];

/** Units that run with no caller: a constructor runs from creation code, which no other unit shares. */
const ROOT_KINDS = new Set(['constructor', 'fallback', 'receive']);

/**
 * The units that ran. The optimizer shares code blocks between functions, and the source map names only one of
 * them, so an anchor that ran does not prove that its unit ran. A unit ran when:
 * - its dispatcher entry point ran (external and public functions);
 * - one of its anchors ran and it is a constructor, fallback or receive; or it has no dispatcher entry point and it
 *   is an external or public function (the index could not find the entry), an override, or a unit that no measured
 *   unit refers to (so any caller is outside the measured code);
 * - one of its anchors ran and a unit that ran refers to it.
 * @param {L1IndexContent} index
 * @param {Set<number>} hits The anchors that ran.
 * @param {Set<number>} entries The units whose dispatcher entry point ran.
 * @returns {Set<number>}
 */
export function reachedUnits(index, hits, entries) {
  const anchorRan = index.units.map(unit => unit.anchors.some(a => hits.has(a)));
  /** @type {Set<number>} */
  const reached = new Set();
  index.units.forEach((unit, i) => {
    const root =
      ROOT_KINDS.has(unit.kind) ||
      (unit.entries === 0 && (unit.selector !== undefined || unit.overrides || unit.callers.length === 0));
    if (entries.has(i) || (anchorRan[i] && root)) {
      reached.add(i);
    }
  });
  for (let changed = true; changed; ) {
    changed = false;
    index.units.forEach((unit, i) => {
      if (!reached.has(i) && anchorRan[i] && unit.callers.some(c => reached.has(c))) {
        reached.add(i);
        changed = true;
      }
    });
  }
  return reached;
}

/**
 * The status of one unit. `unmapped`: the unit has no anchors and did not run. `uncovered`: the unit did not run
 * (see {@link reachedUnits}). `covered` / `partial`: it ran, and every / some anchor that is not an error
 * construction ran.
 * @param {L1IndexContent} index
 * @param {L1Unit} unit
 * @param {Set<number>} hits
 * @param {boolean} reached
 * @returns {{ status: UnitStatus, unreachedLines: number[] }}
 */
export function unitStatus(index, unit, hits, reached) {
  if (unit.anchors.length === 0) {
    return { status: reached ? 'covered' : 'unmapped', unreachedLines: [] };
  }
  const missing = unit.anchors.filter(a => index.anchors[a][4] === 0 && !hits.has(a));
  const unreachedLines = [...new Set(missing.map(a => index.anchors[a][3]))].sort((a, b) => a - b);
  if (!reached) {
    return { status: 'uncovered', unreachedLines };
  }
  return { status: missing.length === 0 ? 'covered' : 'partial', unreachedLines };
}

/**
 * The report of every unit.
 * @param {L1IndexContent} index
 * @param {Set<number>} hits The anchors that ran.
 * @param {Set<number>} entries The units whose dispatcher entry point ran.
 * @returns {UnitReport[]}
 */
export function unitReports(index, hits, entries) {
  const reached = reachedUnits(index, hits, entries);
  return index.units.map((unit, i) => ({
    id: unit.id,
    layer: /** @type {const} */ ('l1'),
    file: index.files[unit.file],
    startLine: unit.startLine,
    endLine: unit.endLine,
    gated: unit.gated,
    ...unitStatus(index, unit, hits, reached.has(i)),
    statements: unit.statements,
    unmappedStatements: unit.unmappedStatements,
  }));
}

/**
 * The report of every Noir entrypoint: covered when a shard reached it, uncovered otherwise.
 * @param {L2Index} index
 * @param {Set<string>} hits
 * @returns {UnitReport[]}
 */
export function l2UnitReports(index, hits) {
  const artifacts = new Map(index.contracts.map(c => [c.name, c.artifact]));
  return index.units.map(unit => ({
    id: unit.id,
    layer: /** @type {const} */ ('l2'),
    file: artifacts.get(unit.contract) ?? '',
    startLine: 0,
    endLine: 0,
    gated: unit.gated,
    status: hits.has(unit.id) ? 'covered' : 'uncovered',
    unreachedLines: [],
    statements: 0,
    unmappedStatements: 0,
  }));
}
