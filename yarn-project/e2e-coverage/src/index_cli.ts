import { relative } from 'node:path';
import { parseArgs } from 'node:util';

import { loadConfig } from './config.js';
import { writeL1Index } from './l1/index_builder.js';

/** `e2e_coverage.mjs index --config <file> [--force]`: writes the L1 index. Returns the exit code. */
export function runIndexCli(argv: string[]): number {
  const { values } = parseArgs({
    args: argv,
    options: { config: { type: 'string' }, force: { type: 'boolean', default: false } },
  });
  if (!values.config) {
    console.error('usage: e2e_coverage.mjs index --config <e2e-coverage.config.json> [--force]');
    return 2;
  }
  const config = loadConfig(values.config);
  const { index, built } = writeL1Index(config, values.force);
  const gated = index.units.filter(u => u.gated).length;
  console.log(
    `${built ? 'Wrote' : 'Kept'} ${relative(process.cwd(), config.l1.index)}: ${index.files.length} files, ` +
      `${index.units.length} units (${gated} gated), ${index.anchors.length} anchors, ${index.codes.length} codes`,
  );
  for (const error of index.errors) {
    console.error(`error: ${error}`);
  }
  return index.errors.length > 0 ? 1 : 0;
}
