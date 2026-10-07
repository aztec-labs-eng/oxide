// Build the selector and creation-code map for one code point.
// Usage: node abi_map.mjs <worktree> <out.json>
// Reads forge artifacts in l1-contracts/out and the Aztec L1 artifacts in yarn-project/node_modules.
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [wt, outPath] = process.argv.slice(2);
const require = createRequire(join(wt, 'yarn-project', 'package.json'));
const { toFunctionSelector, toEventSelector } = require('viem');

const selectors = {};
const events = {};
const creations = {};
const add = (map, k, v) => {
  map[k] ??= [];
  if (!map[k].includes(v)) map[k].push(v);
};
const PREFIX = 1200;

function addAbi(name, abi, bytecode) {
  for (const item of abi) {
    if (item.type === 'function') add(selectors, toFunctionSelector(item), `${name}.${item.name}`);
    if (item.type === 'event') add(events, toEventSelector(item), `${name}.${item.name}`);
    if (item.type === 'error') add(selectors, toFunctionSelector({ ...item, type: 'function', outputs: [] }), `${name}!${item.name}`);
  }
  if (bytecode && bytecode.length > 10 && !bytecode.includes('__$')) {
    const prefix = bytecode.toLowerCase().replace(/^0x/, '').slice(0, PREFIX);
    add(creations, prefix, name);
  }
}

const out = join(wt, 'l1-contracts', 'out');
for (const dir of readdirSync(out)) {
  if (!dir.endsWith('.sol')) continue;
  for (const f of readdirSync(join(out, dir))) {
    if (!f.endsWith('.json')) continue;
    const j = JSON.parse(readFileSync(join(out, dir, f), 'utf8'));
    addAbi(f.replace(/\.json$/, ''), j.abi ?? [], j.bytecode?.object);
  }
}
const aztec = join(wt, 'yarn-project', 'node_modules', '@aztec', 'l1-artifacts', 'dest');
if (existsSync(aztec)) {
  for (const f of readdirSync(aztec)) {
    const m = f.match(/^(.*)Abi\.js$/);
    if (!m) continue;
    const mod = await import(pathToFileURL(join(aztec, f)).href);
    const abi = mod[`${m[1]}Abi`];
    let bytecode;
    const bf = join(aztec, `${m[1]}Bytecode.js`);
    if (existsSync(bf)) {
      const bm = await import(pathToFileURL(bf).href);
      bytecode = bm[`${m[1]}Bytecode`];
    }
    if (abi) addAbi(`aztec:${m[1]}`, abi, bytecode);
  }
}
writeFileSync(outPath, JSON.stringify({ selectors, events, creations, prefix: PREFIX }));
console.log(Object.keys(selectors).length, 'selectors', Object.keys(creations).length, 'creation prefixes');
