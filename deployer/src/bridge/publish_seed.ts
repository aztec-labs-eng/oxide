import { readFileSync } from 'node:fs';

import { parseJson, requireValue } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { catalogPath, publishCatalogBytes } from '../lib/s3_catalog_store.js';
import { deploymentSeedBytes, deploymentSeedSha256, parseSeedDocument, seedFile } from './parse_bridge_seed.js';

export function publishSeed(args: string[]): void {
  const [bridgeId, bucket, expectedHash, ...extra] = args;
  requireValue(bridgeId && bucket && expectedHash && extra.length === 0, 'usage: publish_seed BRIDGE_ID BUCKET SHA256');
  const environment = deployEnvironment().name;
  const file = seedFile(environment, bridgeId);
  const document = parseSeedDocument(parseJson(readFileSync(file), 'bridge seed'));
  requireValue(deploymentSeedSha256(document) === expectedHash, 'deployment seed changed since bridge preparation');
  const ref = publishCatalogBytes(
    bucket,
    catalogPath(environment, `deployments/seeds/bridges/${bridgeId}`),
    deploymentSeedBytes(document),
    digest => `${digest}.json`,
  );
  console.log(JSON.stringify(ref, null, 2));
}
