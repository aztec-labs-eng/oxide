/**
 * @typedef {import('../l1/index_format.js').L1Index} L1Index
 */

/**
 * Lcov of the anchors, for display only: a line is hit when an anchor that starts on it ran. The status of a unit
 * comes from its anchors, because one line can hold several anchors.
 * @param {L1Index} index
 * @param {Set<number>} hits
 * @param {boolean} [complete] Whether absent hits prove that a line did not run.
 * @returns {string}
 */
export function toLcov(index, hits, complete = true) {
  /** @type {Map<number, Map<number, number>>} */
  const files = new Map();
  index.anchors.forEach(([file, , , line], id) => {
    if (!complete && !hits.has(id)) {
      return;
    }
    const lines = files.get(file) ?? new Map();
    files.set(file, lines);
    lines.set(line, Math.max(lines.get(line) ?? 0, hits.has(id) ? 1 : 0));
  });
  let out = '';
  for (const [file, lines] of [...files].sort(([a], [b]) => a - b)) {
    const sorted = [...lines].sort(([a], [b]) => a - b);
    out += `SF:${index.files[file]}\n`;
    for (const [line, hit] of sorted) {
      out += `DA:${line},${hit}\n`;
    }
    out += `LF:${sorted.length}\nLH:${sorted.filter(([, hit]) => hit > 0).length}\nend_of_record\n`;
  }
  return out;
}
