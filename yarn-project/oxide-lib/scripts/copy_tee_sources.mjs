#!/usr/bin/env node
// Copies the enclave code from oxide-lib-tee/src into src/tee/. oxide-lib compiles the copy against the
// @aztec-labs versions that oxide-lib declares. The enclave image compiles the original against the versions that
// oxide-lib-tee declares. Thus an Aztec bump in oxide-lib does not change the enclave PCR0.
//
// Edit the code in oxide-lib-tee/src. The copy is read-only and gitignored, and each run makes it the same as the
// original. The oxide-lib build and lint run this script, and the Jest configs that load oxide-lib sources use it as
// their globalSetup. A run writes only the files that changed, so parallel runs do not disturb each other.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_PACKAGE_DIR = join(PACKAGE_DIR, '..', 'oxide-lib-tee');
const SOURCE_DIR = join(SOURCE_PACKAGE_DIR, 'src');
const TARGET_DIR = join(PACKAGE_DIR, 'src', 'tee');

function listFiles(dir) {
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => relative(dir, join(entry.parentPath, entry.name)));
}

function header(path) {
  return [
    `// GENERATED FILE. DO NOT EDIT. Edit yarn-project/oxide-lib-tee/src/${path} instead.`,
    '// oxide-lib/scripts/copy_tee_sources.mjs copies it here, so that oxide-lib compiles it against its own @aztec-labs versions.',
    '',
  ].join('\n');
}

function readManifest(dir) {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
}

/** Makes src/tee/ the same as oxide-lib-tee/src. Throws if the copy cannot resolve its imports from oxide-lib. */
export default function copyTeeSources() {
  // The copy resolves its imports from oxide-lib, so oxide-lib must declare each runtime dependency of oxide-lib-tee.
  const declared = new Set(Object.keys(readManifest(PACKAGE_DIR).dependencies ?? {}));
  const missing = Object.keys(readManifest(SOURCE_PACKAGE_DIR).dependencies ?? {}).filter(name => !declared.has(name));
  if (missing.length > 0) {
    throw new Error(`@oxide/oxide-lib must declare the dependencies of @oxide/oxide-lib-tee: ${missing.join(', ')}`);
  }

  const sources = listFiles(SOURCE_DIR).filter(path => path.endsWith('.ts'));
  if (sources.length === 0) {
    throw new Error(`No TypeScript sources in ${SOURCE_DIR}`);
  }

  let changed = 0;
  for (const path of sources) {
    const target = join(TARGET_DIR, path);
    const content = header(path) + readFileSync(join(SOURCE_DIR, path), 'utf8');
    if (existsSync(target) && readFileSync(target, 'utf8') === content) {
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    // Write a temporary file and rename it over the target, so that a reader never sees a partial file.
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, content);
    chmodSync(temporary, 0o444);
    renameSync(temporary, target);
    changed++;
  }

  const keep = new Set(sources);
  for (const path of listFiles(TARGET_DIR)) {
    if (!keep.has(path) && !path.endsWith('.tmp')) {
      rmSync(join(TARGET_DIR, path), { force: true });
      changed++;
    }
  }

  if (changed > 0) {
    console.log(`Copied the oxide-lib-tee sources to oxide-lib/src/tee (${changed} files changed)`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    copyTeeSources();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
