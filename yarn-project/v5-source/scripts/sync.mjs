#!/usr/bin/env node
// Copies the v5 refund path from an oxide main checkout into `src/`, verbatim apart from import
// paths, and records what it copied in `SOURCE.json`.
//
//   node scripts/sync.mjs <main-checkout>          # rewrite src/ from the checkout
//   node scripts/sync.mjs <main-checkout> --check  # exit 1 if src/ differs from what a sync would write
//
// The checkout must be at the commit to copy, with its circuits compiled by the Aztec 5.2.0 toolchain
// (`noir-projects/bootstrap.sh build`) and its L1 ABIs generated (`l1-contracts/bootstrap.sh build`, then
// `node yarn-project/l1-contracts/scripts/gen_abis.mjs`).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [checkoutArg, mode] = process.argv.slice(2);
if (!checkoutArg) {
  console.error('usage: sync.mjs <main-checkout> [--check]');
  process.exit(2);
}
const CHECKOUT = resolve(checkoutArg);
const YP = join(CHECKOUT, 'yarn-project');

// The three helpers next removed, and the tests main keeps for the files they pull in.
const ROOTS = [
  'oxide-client/src/atlatl/process_refund_requests.ts',
  'oxide-client/src/deposit_refund_eligibility.ts',
  'oxide-client/src/inbox_sibling_path.ts',
];
const CIRCUITS = ['frozen_notes_refund', 'frozen_deposit_refund', 'unprocessed_deposit_refund'];
// `@oxide/l1-contracts` is a barrel over every L1 binding; the refund path needs only the portal.
const L1_BARREL = 'l1-contracts/src/oxide_portal.ts';

const IMPORT = /((?:import|export)[^'"]*?from\s+|import\(\s*)(['"])([^'"]+)\2/g;

/** Repo-relative (to yarn-project) path of a module specifier, or undefined for an external package. */
function target(from, spec) {
  let t;
  if (spec.startsWith('.')) t = posix.normalize(posix.join(posix.dirname(from), spec));
  else if (spec === '@oxide/l1-contracts') return L1_BARREL;
  else if (spec.startsWith('@oxide/')) {
    const [, pkg, ...rest] = spec.split('/');
    t = `${pkg}/src/${rest.length ? rest.join('/') : 'index.js'}`;
  } else return undefined;
  if (t.endsWith('.json')) return t;
  t = t.replace(/\.js$/, '.ts');
  return t.endsWith('.ts') ? t : `${t}.ts`;
}

/** Where a yarn-project path lands in this package's src/. */
function dest(p) {
  if (p.startsWith('../noir-projects/')) return `artifacts/${posix.basename(p)}`;
  return p.replace(/^([^/]+)\/src\//, '$1/');
}

const read = p => readFileSync(join(YP, p), 'utf8');
const files = new Map();
const todo = [...ROOTS];
for (const root of ROOTS) {
  const test = root.replace(/\.ts$/, '.test.ts');
  if (existsSync(join(YP, test))) todo.push(test);
}
while (todo.length) {
  const f = todo.pop();
  if (files.has(f)) continue;
  if (f === 'l1-contracts/src/artifacts.ts') {
    files.set(f, "export { OxidePortalAbi } from './abis/OxidePortal.js';\n");
    todo.push('l1-contracts/src/abis/OxidePortal.ts');
    continue;
  }
  if (f === 'l1-contracts/src/abis/OxidePortal.ts') {
    // The ABI only: a source portal is deployed already, and its bytecode carries build metadata.
    const src = read(f);
    files.set(f, src.slice(0, src.indexOf('export const OxidePortalBytecode')).trimEnd() + '\n');
    continue;
  }
  if (f.endsWith('.json')) continue;
  let src = read(f);
  src = src.replace(IMPORT, (whole, head, q, spec) => {
    const t = target(f, spec);
    if (!t) return whole;
    todo.push(t);
    let rel = posix.relative(posix.dirname(dest(f)), dest(t)).replace(/\.ts$/, '.js');
    if (!rel.startsWith('.')) rel = `./${rel}`;
    return `${head}${q}${rel}${q}`;
  });
  // A test of a copied file follows it in.
  const test = f.replace(/\.ts$/, '.test.ts');
  if (!f.endsWith('.test.ts') && existsSync(join(YP, test))) todo.push(test);
  files.set(f, src);
}

const commit = execFileSync('git', ['-C', CHECKOUT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const sha256 = s => createHash('sha256').update(s).digest('hex');
// The new relative imports sort into another group, and main does not format its generated ABIs.
const prettierModule = await import(
  pathToFileURL(createRequire(join(PKG, '..', 'package.json')).resolve('prettier')).href
);
const prettier = prettierModule.default ?? prettierModule;
const out = new Map();
for (const [f, src] of files) {
  const filepath = join(PKG, 'src', dest(f));
  const config = await prettier.resolveConfig(filepath);
  out.set(`src/${dest(f)}`, await prettier.format(src, { ...config, filepath }));
}
const circuits = {};
for (const c of CIRCUITS) {
  const json = readFileSync(join(CHECKOUT, 'noir-projects', c, 'target', `${c}.json`), 'utf8');
  out.set(`src/artifacts/${c}.json`, json);
  circuits[c] = { hash: String(JSON.parse(json).hash), sha256: sha256(json) };
}
const manifest = {
  comment: 'Written by scripts/sync.mjs. Do not edit.',
  oxideMainCommit: commit,
  aztecVersion: '5.2.0',
  circuits,
  files: Object.fromEntries(
    [...out]
      .filter(([p]) => !p.endsWith('.json'))
      .map(([p, s]) => [p, sha256(s)])
      .sort(),
  ),
};
out.set('SOURCE.json', JSON.stringify(manifest, null, 2) + '\n');

function write(root) {
  rmSync(join(root, 'src'), { recursive: true, force: true });
  for (const [p, s] of out) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), s);
  }
}

if (mode === '--check') {
  const tmp = mkdtempSync(join(tmpdir(), 'v5-source-'));
  write(tmp);
  const list = root =>
    readdirSync(join(root, 'src'), { recursive: true })
      .map(p => `src/${p}`)
      .filter(p => p.includes('.'));
  const drift = [...new Set([...list(tmp), ...list(PKG), 'SOURCE.json'])].filter(p => {
    const a = join(tmp, p);
    const b = join(PKG, p);
    return !existsSync(a) || !existsSync(b) || readFileSync(a, 'utf8') !== readFileSync(b, 'utf8');
  });
  rmSync(tmp, { recursive: true, force: true });
  if (drift.length) {
    console.error(`src/ differs from oxide main ${commit}:\n  ${drift.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`src/ matches oxide main ${commit}`);
} else {
  write(PKG);
  console.log(`copied ${files.size} modules from oxide main ${commit} into ${relative(process.cwd(), PKG)}/src`);
}
