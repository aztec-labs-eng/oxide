/**
 * `--<flag> <value>` parsing for the ops scripts.
 */

/**
 * Pop a `--<name> <value>` arg out of an argv-style array and return it (or `undefined`).
 */
export function parseStringFlag(argv: readonly string[], name: string): string | undefined {
  const idx = argv.indexOf(`--${name}`);
  if (idx === -1) {
    return undefined;
  }
  const value = argv[idx + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`--${name} requires a value`);
  }
  return value;
}
