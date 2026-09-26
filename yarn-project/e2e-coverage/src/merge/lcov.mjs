/**
 * @typedef {import('../l1/index_format.js').L1IndexContent} L1IndexContent
 * @typedef {Map<string, Map<number, number>>} LineHits Hit count per line, per repo-relative path.
 */

/**
 * Lcov of the anchors, for display only: a line is hit when an anchor that starts on it ran. The status of a unit
 * comes from its anchors, because one line can hold several anchors.
 * @param {L1IndexContent} index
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
  let path = '';
  let found = -1;
  let hit = -1;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('SF:')) {
      if (lines) {
        throw new Error('missing end_of_record');
      }
      path = line.slice(3).trim();
      if (!path) {
        throw new Error('empty source path');
      }
      lines = new Map();
      found = -1;
      hit = -1;
    } else if (line.startsWith('DA:')) {
      const match = /^DA:([1-9]\d*),(\d+)(?:,[^,]+)?$/.exec(line);
      if (!lines || !match) {
        throw new Error('invalid DA record');
      }
      const n = Number(match[1]);
      const count = Number(match[2]);
      if (!Number.isSafeInteger(n) || !Number.isSafeInteger(count) || lines.has(n)) {
        throw new Error('invalid or duplicate line count');
      }
      lines.set(n, count);
    } else if (line.startsWith('LF:') || line.startsWith('LH:')) {
      if (!lines || !/^(LF|LH):\d+$/.test(line)) {
        throw new Error('invalid line summary');
      }
      if (line.startsWith('LF:')) {
        if (found !== -1) {
          throw new Error('duplicate LF record');
        }
        found = Number(line.slice(3));
      } else {
        if (hit !== -1) {
          throw new Error('duplicate LH record');
        }
        hit = Number(line.slice(3));
      }
    } else if (line === 'end_of_record') {
      if (!lines || found !== lines.size || hit !== [...lines.values()].filter(c => c > 0).length) {
        throw new Error('missing or inconsistent line summary');
      }
      mergeLineHits(files, new Map([[path, lines]]));
      lines = undefined;
    }
  }
  if (lines) {
    throw new Error('missing end_of_record');
  }
  if (files.size === 0 || ![...files.values()].some(records => records.size > 0)) {
    throw new Error('no line coverage records');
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
 * @param {boolean} [complete] Whether zero counts prove that a line did not run.
 * @returns {string}
 */
export function lineHitsToLcov(files, complete = true) {
  let out = '';
  for (const [path, lines] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    const sorted = [...lines].filter(([, count]) => complete || count > 0).sort(([a], [b]) => a - b);
    out += `SF:${path}\n`;
    for (const [n, count] of sorted) {
      out += `DA:${n},${count}\n`;
    }
    out += `LF:${sorted.length}\nLH:${sorted.filter(([, count]) => count > 0).length}\nend_of_record\n`;
  }
  return out;
}
