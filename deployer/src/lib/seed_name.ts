import { stringField } from './commands.js';
import { environmentName, hashedUnitIds } from './environment.js';

// In an environment whose profile sets hashedUnitIds, a unit ID is the name of its seed and a digest of the values
// that are fixed for the ID: `<seed name>-<8 hex>`, such as `bfc-0a1b2c3d` for the seed `bfc`. A new digest is a new
// ID, and every ID of one seed reads the same seed file. Elsewhere, and for an ID without a digest, a unit reads the
// seed of its own ID.
export function seedName(environment: unknown, id: string): string {
  const name = stringField(environment, 'environment', environmentName);
  const hashed = hashedUnitIds(name) ? /^(.+)-[0-9a-f]{8}$/.exec(id) : null;
  return hashed ? hashed[1]! : id;
}
