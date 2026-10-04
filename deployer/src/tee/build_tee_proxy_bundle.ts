import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { requireValue, root, run } from '../lib/commands.js';

export async function buildProxyBundle(args: string[]): Promise<void> {
  const [output, ...extra] = args;
  requireValue(output && extra.length === 0, 'usage: build_tee_proxy_bundle OUTPUT_FILE');
  const proxyRoot = path.join(root, 'yarn-project/tee-proxy');
  run('npm', ['ci', '--workspaces=false', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: proxyRoot,
    maxBuffer: 8 * 1024 * 1024,
  });
  run('npm', ['run', 'build', '--workspaces=false'], { cwd: proxyRoot, maxBuffer: 8 * 1024 * 1024 });
  const files: Record<string, string> = {};
  for (const name of ['package.json', 'dest/framing.js', 'dest/proxy.js']) {
    files[name] = (await readFile(path.join(proxyRoot, name))).toString('base64');
  }
  const bytes = Buffer.from(`${JSON.stringify({ schemaVersion: 1, files })}\n`);
  await mkdir(path.dirname(path.resolve(output)), { recursive: true });
  await writeFile(output, bytes, { mode: 0o644 });
  console.error(`proxy bundle: ${path.resolve(output)}`);
  console.error(`sha256: ${createHash('sha256').update(bytes).digest('hex')}`);
}
