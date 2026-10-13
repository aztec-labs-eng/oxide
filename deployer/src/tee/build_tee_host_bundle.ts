import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { create as createTar } from 'tar';

import { requireValue, root } from '../lib/commands.js';

// These are the paths Terraform extracts from the archive on the parent host.
const hostFiles = [
  { name: 'bin/boot-tee', mode: 0o755 },
  { name: 'systemd/oxide-tee-host.service', mode: 0o644 },
  { name: 'systemd/oxide-tee-enclave.service', mode: 0o644 },
  { name: 'systemd/oxide-tee-vsock-bridge.service', mode: 0o644 },
  { name: 'systemd/oxide-tee-proxy.service', mode: 0o644 },
] as const;

export async function buildHostBundle(args: string[]): Promise<void> {
  const [output, ...extra] = args;
  requireValue(output && extra.length === 0, 'usage: build_tee_host_bundle OUTPUT_FILE');
  const outputFile = path.resolve(output);
  const sourceDir = path.join(root, 'tee-host');
  const stagingDir = await mkdtemp(path.join(os.tmpdir(), 'oxide-tee-host-'));

  try {
    // Stage copies with explicit modes so checkout permissions and umask cannot change the bundle.
    for (const { name, mode } of hostFiles) {
      const source = path.join(sourceDir, name);
      const sourceStat = await lstat(source);
      requireValue(sourceStat.isFile(), `missing regular source file: ${source}`);
      const destination = path.join(stagingDir, name);
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, await readFile(source), { mode });
      await chmod(destination, mode);
    }

    await mkdir(path.dirname(outputFile), { recursive: true });
    await createTar(
      {
        cwd: stagingDir,
        file: outputFile,
        gzip: true,
        mtime: new Date(0),
        noPax: true,
        portable: true,
        strict: true,
      },
      hostFiles.map(({ name }) => name),
    );
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }

  const sha256 = createHash('sha256')
    .update(await readFile(outputFile))
    .digest('hex');
  console.error(`host runtime bundle: ${outputFile}`);
  console.error(`sha256: ${sha256}`);
}
