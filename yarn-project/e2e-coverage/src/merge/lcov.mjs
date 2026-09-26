/**
 * @typedef {import('../l1/index_format.js').L1Index} L1Index
 * @typedef {Map<string, Map<number, number>>} LineHits Hit count per line, per repo-relative path.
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

/**
 * The `DA` records of an lcov file.
 * @param {string} text
 * @returns {LineHits}
 */
export function parseLcov(text) {
  /** @type {LineHits} */
  const files = new Map();
  /** @type {Map<number, number> | undefined} */
  let lines;
  for (const line of text.split('\n')) {
    if (line.startsWith('SF:')) {
      const path = line.slice(3).trim();
      lines = files.get(path) ?? new Map();
      files.set(path, lines);
    } else if (line.startsWith('DA:') && lines) {
      const [n, count] = line.slice(3).split(',').map(Number);
      lines.set(n, (lines.get(n) ?? 0) + count);
    } else if (line.startsWith('end_of_record')) {
      lines = undefined;
    }
  }
  return files;
}

/**
 * Adds the hits of `from` to `into`.
 * @param {LineHits} into
 * @param {LineHits} from
 */
export function mergeLineHits(into, from) {
  for (const [path, lines] of from) {
    const target = into.get(path) ?? new Map();
    into.set(path, target);
    for (const [n, count] of lines) {
      target.set(n, (target.get(n) ?? 0) + count);
    }
  }
}

/**
 * Lcov with `DA` records only.
 * @param {LineHits} files
 * @returns {string}
 */
export function lineHitsToLcov(files) {
  let out = '';
  for (const [path, lines] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    const sorted = [...lines].sort(([a], [b]) => a - b);
    out += `SF:${path}\n`;
    for (const [n, count] of sorted) {
      out += `DA:${n},${count}\n`;
    }
    out += `LF:${sorted.length}\nLH:${sorted.filter(([, count]) => count > 0).length}\nend_of_record\n`;
  }
  return out;
}
