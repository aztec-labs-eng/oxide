/**
 * @typedef {import('../l1/index_format.js').L1Index} L1Index
 * @typedef {import('../l1/index_format.js').L1Unit} L1Unit
 * @typedef {'covered' | 'partial' | 'uncovered' | 'unmapped'} UnitStatus
 * @typedef {object} UnitReport
 * @property {string} id
 * @property {string} file
 * @property {number} startLine
 * @property {number} endLine
 * @property {boolean} gated
 * @property {UnitStatus} status
 * @property {number[]} unreachedLines Lines of the anchors that did not run, error constructions not counted.
 * @property {number} statements
 * @property {number} unmappedStatements
 */

/** How bad each status is. `uncovered` and `unmapped` are equally bad. */
export const STATUS_ORDER = /** @type {const} */ ({ covered: 0, partial: 1, uncovered: 2, unmapped: 2 });

/** @type {readonly UnitStatus[]} */
export const STATUSES = ['covered', 'partial', 'uncovered', 'unmapped'];

/**
 * The status of one unit. `unmapped`: the unit has no anchors. `uncovered`: no anchor ran, error constructions
 * included. `covered` / `partial`: every / some anchor that is not an error construction ran.
 * @param {L1Index} index
 * @param {L1Unit} unit
 * @param {Set<number>} hits
 * @returns {{ status: UnitStatus, unreachedLines: number[] }}
 */
export function unitStatus(index, unit, hits) {
  if (unit.anchors.length === 0) {
    return { status: 'unmapped', unreachedLines: [] };
  }
  const missing = unit.anchors.filter(a => index.anchors[a][4] === 0 && !hits.has(a));
  const unreachedLines = [...new Set(missing.map(a => index.anchors[a][3]))].sort((a, b) => a - b);
  if (!unit.anchors.some(a => hits.has(a))) {
    return { status: 'uncovered', unreachedLines };
  }
  return { status: missing.length === 0 ? 'covered' : 'partial', unreachedLines };
}

/**
 * The report of every unit.
 * @param {L1Index} index
 * @param {Set<number>} hits
 * @returns {UnitReport[]}
 */
export function unitReports(index, hits) {
  return index.units.map(unit => ({
    id: unit.id,
    file: index.files[unit.file],
    startLine: unit.startLine,
    endLine: unit.endLine,
    gated: unit.gated,
    ...unitStatus(index, unit, hits),
    statements: unit.statements,
    unmappedStatements: unit.unmappedStatements,
  }));
}
