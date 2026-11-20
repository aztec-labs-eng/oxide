import { requireValue } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { type CatalogRef, catalogPath, publishCatalogBytes } from '../lib/s3_catalog_store.js';
import { deploymentSeedBytes, deploymentSeedSha256, readSeedDocument } from './parse_bridge_seed.js';

// Publishes the deployment inputs of the checked-in bridge seed, which must be the seed that the root inputs were
// made from.
export function publishBridgeSeed(
  bridgeId: string,
  bridgeFactory: string,
  bucket: string,
  expectedHash: string,
): CatalogRef {
  const environment = deployEnvironment().name;
  const document = readSeedDocument(environment, bridgeId, bridgeFactory);
  requireValue(deploymentSeedSha256(document) === expectedHash, 'deployment seed changed since bridge preparation');
  return publishCatalogBytes(
    bucket,
    catalogPath(environment, `deployments/seeds/bridges/${bridgeId}`),
    deploymentSeedBytes(document),
    digest => `${digest}.json`,
  );
}
