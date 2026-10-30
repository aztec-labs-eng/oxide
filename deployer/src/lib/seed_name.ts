import { requireValue, stringField } from './commands.js';
import { environmentName, sharedSeeds } from './environment.js';

// In an environment whose profile sets sharedSeeds, a unit ID is its seed name and a label, `<seed name>-<label>`, and
// the unit reads the seed of its seed name: `bfc-0a1b2c3d` and `bfc-test` both read `bfc`. The nightly plan sets the
// label to a digest of the values that are fixed for the ID. Elsewhere a unit reads the seed of its own ID.
export function seedName(environment: unknown, id: string): string {
  if (!sharedSeeds(stringField(environment, 'environment', environmentName))) return id;
  const label = id.lastIndexOf('-');
  requireValue(label > 0, `unit ID ${id} has no label; with sharedSeeds an ID is <seed name>-<label>`);
  return id.slice(0, label);
}
