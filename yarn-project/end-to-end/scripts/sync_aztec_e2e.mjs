#!/usr/bin/env node
// Copies the e2e fixtures that the harness uses from aztec-node into src/aztec_e2e/: setup(), its options and the test
// wallet. aztec-node no longer publishes @aztec-labs/end-to-end (aztec-node#317), so the harness keeps its own copy,
// taken at the aztec-node tag of the pinned @aztec-labs/* version. After an Aztec bump, run it with the new tag, then
// format the copy:
//
//   node scripts/sync_aztec_e2e.mjs v6.0.0 && ../bootstrap.sh format end-to-end
//
// Do not edit the copy by hand, so that each sync stays a plain copy.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const FILES = [
  'fixtures/fixtures.ts',
  'fixtures/get_bb_config.ts',
  'fixtures/get_noir_execute_config.ts',
  'fixtures/logging.ts',
  'fixtures/setup.ts',
  'fixtures/standard_contracts_genesis.ts',
  'fixtures/timing.ts',
  'fixtures/with_telemetry_utils.ts',
  'test-wallet/test_wallet.ts',
  'test-wallet/utils.ts',
];
// Two modules re-export the token bridge harness, which the Oxide harness does not use.
const DROPPED = "export { deployAndInitializeTokenAndBridgeContracts } from '../shared/cross_chain_test_harness.js';\n";
const TARGET = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'aztec_e2e');

const tag = process.argv[2];
if (!tag) {
  console.error('usage: sync_aztec_e2e.mjs <aztec-node tag>');
  process.exit(1);
}

const sources = new Map();
for (const file of FILES) {
  const url = `https://raw.githubusercontent.com/aztec-labs-eng/aztec-node/${tag}/yarn-project/end-to-end/src/${file}`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${url}: HTTP ${response.status}`);
  }
  sources.set(file, (await response.text()).replace(DROPPED, ''));
}

// A module the copy imports must be in the copy too, or the harness would not build.
for (const [file, source] of sources) {
  for (const [, spec] of source.matchAll(/from '(\.{1,2}\/[^']+)'/g)) {
    const target = normalize(join(dirname(file), spec)).replace(/\.js$/, '.ts');
    if (!sources.has(target)) {
      throw new Error(
        `${file} imports ${spec}, which is not in FILES. Add it to FILES, or drop the import as DROPPED does.`,
      );
    }
  }
}

for (const [file, source] of sources) {
  const path = join(TARGET, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source);
}
writeFileSync(
  join(TARGET, 'README.md'),
  `# Aztec e2e fixtures\n\nA copy of aztec-node's \`yarn-project/end-to-end/src\` modules at \`${tag}\`, written by \`scripts/sync_aztec_e2e.mjs\`. Do not edit it: run the script with the aztec-node tag of the pinned \`@aztec-labs/*\` version.\n`,
);
