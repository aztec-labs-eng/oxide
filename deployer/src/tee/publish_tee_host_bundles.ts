import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cleanCommit, requireValue, run } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { bucketPattern } from '../lib/release_schema.js';
import { catalogPath, publishCatalogBytes } from '../lib/s3_catalog_store.js';
import { buildHostBundle } from './build_tee_host_bundle.js';

export async function publishHostBundles(args: string[]): Promise<void> {
  const [bucket, hostFile, proxyFile, ...extra] = args;
  requireValue(
    bucket && hostFile && proxyFile && extra.length === 0,
    'usage: publish_tee_host_bundles BUCKET HOST_BUNDLE PROXY_BUNDLE',
  );
  requireValue(bucketPattern.test(bucket), 'invalid S3 bucket');
  const environment = deployEnvironment().name;
  const sourceCommit = cleanCommit();
  const staging = mkdtempSync(path.join(os.tmpdir(), 'oxide-tee-publish-'));
  try {
    const rebuiltHost = path.join(staging, 'host-runtime.tar.gz');
    const rebuiltProxy = path.join(staging, 'proxy.bundle');
    await buildHostBundle([rebuiltHost]);
    run('node', ['deployer/dist/cli.js', 'build_tee_proxy_bundle', rebuiltProxy], { inherit: true });
    for (const [expected, rebuilt] of [
      [hostFile, rebuiltHost],
      [proxyFile, rebuiltProxy],
    ] as const) {
      const expectedHash = createHash('sha256').update(readFileSync(expected)).digest('hex');
      const rebuiltHash = createHash('sha256').update(readFileSync(rebuilt)).digest('hex');
      requireValue(expectedHash === rebuiltHash, `${expected} differs from a fresh build of the committed source`);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  const hostRuntimeBundle = publishCatalogBytes(
    bucket,
    catalogPath(environment, 'artifacts/host/runtime'),
    readFileSync(hostFile),
    digest => `${digest}/host-runtime.tar.gz`,
  );
  const proxyBundle = publishCatalogBytes(
    bucket,
    catalogPath(environment, 'artifacts/host/proxy'),
    readFileSync(proxyFile),
    digest => `${digest}/proxy.bundle`,
  );
  console.log(JSON.stringify({ sourceCommit, hostRuntimeBundle, proxyBundle }, null, 2));
}
