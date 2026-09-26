#!/usr/bin/env node
// The e2e coverage CLI. `index` needs the built package (dest/). `merge` and `write-gaps` need only Node and git, so a
// CI job can run them from a plain checkout.
const USAGE = `usage:
  e2e_coverage.mjs index --config <file> [--force]
  e2e_coverage.mjs merge --shards <dir> --index <file> --suites <file|a,b,...> --out <dir>
                         [--gaps <file>] [--report-only] [--diff-base <rev>] [--summary <file>] [--root <dir>]
  e2e_coverage.mjs write-gaps --gaps <file> <report.json>...`;

const [command, ...args] = process.argv.slice(2);

if (command === 'index') {
  const { runIndexCli } = await import(new URL('../dest/index_cli.js', import.meta.url).href);
  process.exitCode = await runIndexCli(args);
} else if (command === 'merge') {
  const { runMergeCli } = await import('../src/merge/cli.mjs');
  process.exitCode = runMergeCli(args);
} else if (command === 'write-gaps') {
  const { runWriteGapsCli } = await import('../src/merge/cli.mjs');
  process.exitCode = runWriteGapsCli(args);
} else {
  console.error(USAGE);
  process.exitCode = 2;
}
