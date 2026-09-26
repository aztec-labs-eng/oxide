import { relative } from 'node:path';
import { parseArgs } from 'node:util';

import { loadConfig } from './config.js';
import { writeIndex } from './index_builder.js';

/** `e2e_coverage.mjs index --config <file> [--force]`: writes the index. Returns the exit code. */
export async function runIndexCli(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: { config: { type: 'string' }, force: { type: 'boolean', default: false } },
  });
  if (!values.config) {
    console.error('usage: e2e_coverage.mjs index --config <e2e-coverage.config.json> [--force]');
    return 2;
  }
  const config = loadConfig(values.config);
  const { index, built } = await writeIndex(config, values.force);
  const gated = index.units.filter(u => u.gated).length;
  console.log(
    `${built ? 'Wrote' : 'Kept'} ${relative(process.cwd(), config.index)}: ${index.files.length} Solidity files, ` +
      `${index.units.length} units (${gated} gated), ${index.anchors.length} anchors, ${index.codes.length} codes, ` +
      `${index.l2?.units.length ?? 0} Noir entrypoints`,
  );
  for (const error of index.errors) {
    console.error(`error: ${error}`);
  }
  return index.errors.length > 0 ? 1 : 0;
}
