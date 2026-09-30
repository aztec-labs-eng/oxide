import { readFileSync } from 'node:fs';
import path from 'node:path';
import { catalogPath, fileSha256, publishCatalogFile } from './catalog.js';
import { parseJson, record, requireValue, root, stringField } from './lib/commands.js';

const label = /^[a-z][a-z0-9-]*[a-z0-9]$/;

export function publishTarget(args: string[]): void {
  const [filename, environment, bucket, expectedHash, ...extra] = args;
  requireValue(filename && environment && bucket && expectedHash && extra.length === 0,
    'usage: publish_target TARGET_FILENAME ENVIRONMENT BUCKET SHA256');
  const bridgeId = stringField(filename, 'target filename', /^brg-[a-z0-9-]+\.json$/).slice(0, -5);
  requireValue(label.test(environment) && bridgeId.startsWith(`brg-${environment}-`),
    'target filename differs from environment');
  const file = path.join(root, 'deployments/targets', filename);
  const target = record(parseJson(readFileSync(file), 'target'), 'target');
  requireValue(target.environment === environment && bridgeId === `brg-${environment}-${target.id}`,
    'target identity differs from filename');
  requireValue(fileSha256(file) === expectedHash, 'target changed since core preparation');
  const ref = publishCatalogFile(bucket,
    catalogPath(environment, `deployments/targets/${bridgeId}`), file, digest => `${digest}.json`);
  console.log(JSON.stringify(ref, null, 2));
}
