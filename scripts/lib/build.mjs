import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { resolve, relative, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export function fail(message) { throw new Error(message); }
export function path(...parts) { return resolve(root, ...parts); }
export function sha(file) { return createHash('sha256').update(readFileSync(file)).digest('hex'); }
export function files(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const name = resolve(dir, entry.name);
    return entry.isDirectory() ? files(name) : entry.isFile() ? [name] : [];
  }).sort();
}
export function sourceFiles(dirs) {
  return dirs.flatMap(dir => files(path(dir))).filter(file =>
    !file.includes('/target/') && !file.includes('/node_modules/') && !file.includes('/.deps/')
  ).sort();
}
export function checksums(filePaths, base = root) {
  return Object.fromEntries(filePaths.sort().map(file => [relative(base, file), sha(file)]));
}
export function prepare(dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
}
export function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}
export function run(command, args, cwd = root) {
  console.log(`$ ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', env: process.env });
  if (result.error) fail(`${command}: ${result.error.message}`);
  if (result.status !== 0) fail(`${command} exited ${result.status}`);
}
export function capture(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' });
  if (result.error || result.status !== 0) fail(`${command}: ${result.error?.message || result.stderr}`);
  return result.stdout.trim();
}
export function requireVersion(command, args, expected) {
  const actual = capture(command, args);
  if (!actual.includes(expected)) fail(`${command} version mismatch: expected ${expected}, got ${actual}`);
  return actual.split('\n')[0];
}
export function checkEqual(a, b, label) {
  if (!existsSync(a) || !existsSync(b) || sha(a) !== sha(b)) fail(`${label} does not match: ${relative(root, a)} and ${relative(root, b)}`);
}
export function requireFile(file) {
  if (!existsSync(file) || !statSync(file).isFile()) fail(`Missing ${relative(root, file)}`);
  return file;
}
export function manifest(stage, values, inputFiles) {
  const outputFiles = files(path('dist', stage)).filter(file => !file.endsWith('/manifest.json'));
  const inputs = checksums(inputFiles);
  const outputs = checksums(outputFiles, path('dist', stage));
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  writeJson(path('dist', stage, 'manifest.json'), {
    schema: 1,
    stage,
    ...values,
    inputDigest: digest({ stage, ...values, inputs }),
    outputDigest: digest(outputs),
    inputs,
    outputs,
  });
}
export function verifyManifest(stage) {
  const dir = path('dist', stage);
  const data = JSON.parse(readFileSync(requireFile(resolve(dir, 'manifest.json')), 'utf8'));
  if (data.schema !== 1 || data.stage !== stage) fail(`Invalid ${stage} manifest`);
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const { schema, inputDigest, outputDigest, outputs, inputs, ...values } = data;
  if (inputDigest !== digest({ ...values, inputs }) || outputDigest !== digest(outputs)) fail(`${stage} manifest digest mismatch`);
  for (const [name, hash] of Object.entries(data.outputs)) {
    const file = resolve(dir, name);
    if (!file.startsWith(`${dir}/`) || !existsSync(file) || sha(file) !== hash) fail(`${stage} output failed hash check: ${name}`);
  }
  for (const [name, hash] of Object.entries(data.inputs)) {
    const file = path(name);
    if (!file.startsWith(`${root}/`) || !existsSync(file) || sha(file) !== hash) fail(`${stage} input changed after build: ${name}`);
  }
  return data;
}
