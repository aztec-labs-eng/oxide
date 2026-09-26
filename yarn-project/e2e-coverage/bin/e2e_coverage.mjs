#!/usr/bin/env node
// The e2e coverage CLI. `index` needs the built package (dest/).
const USAGE = `usage:
  e2e_coverage.mjs index --config <file> [--force]`;

const [command, ...args] = process.argv.slice(2);

if (command === 'index') {
  const { runIndexCli } = await import(new URL('../dest/index_cli.js', import.meta.url).href);
  process.exitCode = runIndexCli(args);
} else {
  console.error(USAGE);
  process.exitCode = 2;
}
