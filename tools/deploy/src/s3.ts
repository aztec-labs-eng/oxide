import { createHash } from 'node:crypto';
import { createReadStream, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseJson, record, requireValue, run } from './lib/commands.js';
import type { ObjectRef } from './release_schema.js';

export function awsJson(region: string, args: string[]): Record<string, unknown> {
  return record(parseJson(run('aws', ['s3api', ...args, '--region', region, '--output', 'json', '--no-cli-pager']).stdout, 'AWS response'), 'AWS response');
}

export async function downloadAndHash(region: string, ref: Pick<ObjectRef, 'bucket' | 'key' | 'versionId'>, includeBytes = false): Promise<{ sha256: string; bytes?: Buffer }> {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-tee-lock-'));
  const destination = path.join(directory, 'object');
  try {
    const response = awsJson(region, ['get-object', '--bucket', ref.bucket, '--key', ref.key, '--version-id', ref.versionId, destination]);
    requireValue(response.VersionId === ref.versionId, 'S3 returned a different object version');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(destination)) hash.update(chunk);
    return { sha256: hash.digest('hex'), bytes: includeBytes ? readFileSync(destination) : undefined };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
