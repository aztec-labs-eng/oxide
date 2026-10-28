import { requireValue } from './commands.js';
import { maxUnitIdLength, unitIdPattern } from './unit_id.js';

// A run can deploy a unit under an ID that is not the name of its checked-in seed. OXIDE_SEED_ALIASES lists those
// units as ID=seed pairs, separated by commas, for example `bfc-dev-0a1b2c3d=bfc-dev`. A unit without an alias reads
// the seed of its own ID, so a run without aliases reads seeds as before. A seed does not name other units, so an
// alias changes only which seed file a unit reads.
export function seedAliases(value: string = process.env.OXIDE_SEED_ALIASES ?? ''): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const pair of value.split(',').map(item => item.trim())) {
    if (!pair) continue;
    const [id, seed, ...extra] = pair.split('=');
    requireValue(id && seed && extra.length === 0, `seed alias ${pair} is not ID=seed`);
    for (const name of [id, seed]) {
      requireValue(
        unitIdPattern.test(name) && name.length <= maxUnitIdLength,
        `seed alias ${pair} names an invalid unit ID: ${name}`,
      );
    }
    requireValue(id !== seed, `seed alias ${pair} names its own seed`);
    requireValue(!aliases.has(id), `seed aliases name ${id} twice`);
    aliases.set(id, seed);
  }
  return aliases;
}

// The seed that the unit `id` reads.
export function seedName(id: string): string {
  return seedAliases().get(id) ?? id;
}
