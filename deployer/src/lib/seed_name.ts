import { stringField } from './commands.js';
import { environmentName, sharedSeeds } from './environment.js';

// In an environment whose profile sets sharedSeeds, a unit ID `<seed name>-<8 hex>` reads the seed of its seed name,
// so every such ID of one seed shares one seed file: `bfc-0a1b2c3d` reads `bfc`. The nightly plan gives these IDs, with
// a digest of the values that are fixed for the ID. Elsewhere, and for an ID without the suffix, a unit reads the seed
// of its own ID.
export function seedName(environment: unknown, id: string): string {
  const name = stringField(environment, 'environment', environmentName);
  const hashed = sharedSeeds(name) ? /^(.+)-[0-9a-f]{8}$/.exec(id) : null;
  return hashed ? hashed[1]! : id;
}
