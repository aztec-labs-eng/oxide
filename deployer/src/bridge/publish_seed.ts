import { requireValue } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { catalogPath, publishCatalogBytes } from '../lib/s3_catalog_store.js';
import { deploymentSeedBytes, deploymentSeedSha256, readSeedDocument } from './parse_bridge_seed.js';

export function publishSeed(args: string[]): void {
  const [bridgeId, bridgeFactory, bucket, expectedHash, ...extra] = args;
  requireValue(
    bridgeId && bridgeFactory && bucket && expectedHash && extra.length === 0,
    'usage: publish_seed BRIDGE_ID BRIDGE_FACTORY_ID BUCKET SHA256',
  );
  const environment = deployEnvironment().name;
  const document = readSeedDocument(environment, bridgeId, bridgeFactory);
  requireValue(deploymentSeedSha256(document) === expectedHash, 'deployment seed changed since bridge preparation');
  const ref = publishCatalogBytes(
    bucket,
    catalogPath(environment, `deployments/seeds/bridges/${bridgeId}`),
    deploymentSeedBytes(document),
    digest => `${digest}.json`,
  );
  console.log(JSON.stringify(ref, null, 2));
}
