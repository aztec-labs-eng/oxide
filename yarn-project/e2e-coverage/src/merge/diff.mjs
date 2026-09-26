import { execFileSync } from 'node:child_process';

/**
 * @param {string} root
 * @param {string[]} args
 * @returns {string}
 */
function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

/**
 * The new-side lines that a unified diff with zero context changes, per path. A pure deletion marks the line before
 * it, so the unit that lost the lines still counts as changed.
 * @param {string} text
 * @returns {Map<string, Set<number>>}
 */
export function parseDiff(text) {
  /** @type {Map<string, Set<number>>} */
  const lines = new Map();
  /** @type {Set<number> | undefined} */
  let current;
  for (const line of text.split('\n')) {
    if (line.startsWith('+++ ')) {
      const path = line.slice(4);
      current = undefined;
      if (path.startsWith('b/')) {
        current = lines.get(path.slice(2)) ?? new Set();
        lines.set(path.slice(2), current);
      }
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && current) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      if (count === 0) {
        current.add(Math.max(start, 1));
      }
      for (let n = start; n < start + count; n++) {
        current.add(n);
      }
    }
  }
  return lines;
}

/**
 * The lines that HEAD changes since its merge base with `base`.
 * @param {string} root
 * @param {string} base
 * @returns {{ mergeBase: string, lines: Map<string, Set<number>> }}
 */
export function changedLines(root, base) {
  const mergeBase = git(root, ['merge-base', base, 'HEAD']).trim();
  return { mergeBase, lines: parseDiff(git(root, ['diff', '--unified=0', '--no-color', mergeBase, 'HEAD'])) };
}

/**
 * The content of `path` at `rev`, or undefined when it does not exist there.
 * @param {string} root
 * @param {string} rev
 * @param {string} path
 * @returns {string | undefined}
 */
export function fileAt(root, rev, path) {
  try {
    return git(root, ['show', `${rev}:${path}`]);
  } catch {
    return undefined;
  }
}
