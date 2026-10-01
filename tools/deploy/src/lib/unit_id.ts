import { requireValue, stringField } from './commands.js';
import { deployEnvironment, environmentName } from './environment.js';

// One grammar for every unit ID: a kind prefix, a hyphen and digits, such as brg-008. The environment is not part
// of an ID; tooling combines the two wherever uniqueness needs both (see unitScope). Terraform, shell and the
// registrar carry literal copies of this grammar, which test_unit_id keeps in step with unitPrefix.
export type UnitKind = 'bridge' | 'channel' | 'fleet' | 'relayer' | 'nameStack' | 'entry';

export const unitPrefix: Record<UnitKind, string> = {
  bridge: 'brg', channel: 'chn', fleet: 'flt', relayer: 'rly', nameStack: 'ns', entry: 'dep',
};

export const unitKinds = Object.keys(unitPrefix) as UnitKind[];
export const maxUnitIdLength = 32;
const unitName = /^[0-9]+$/;

export function parseUnitId(kind: UnitKind, value: unknown, what = `${kind} ID`): string {
  const id = stringField(value, what);
  const prefix = `${unitPrefix[kind]}-`;
  requireValue(id.startsWith(prefix) && unitName.test(id.slice(prefix.length)) && id.length <= maxUnitIdLength,
    `${what} must be ${prefix}<digits>, at most ${maxUnitIdLength} characters: ${id}`);
  return id;
}

// The scope of a unit outside the catalog. Etherplan mixers and L2 salts hang off it.
export function unitScope(environment: unknown, kind: UnitKind, id: unknown): string {
  return `${stringField(environment, 'environment', environmentName)}/${parseUnitId(kind, id)}`;
}

// The Etherplan mixer of a unit: every CREATE2 salt in its specs derives from this string.
export function etherplanMixer(environment: unknown, kind: UnitKind, id: unknown): string {
  return `oxide/${unitScope(environment, kind, id)}`;
}

// unit_id KIND ID [--mixer]: checks an ID, and prints it or its Etherplan mixer in the target environment.
export function unitIdCommand(args: string[]): void {
  const [kind, id, flag, ...extra] = args;
  requireValue(kind && id && extra.length === 0 && (flag === undefined || flag === '--mixer'),
    `usage: unit_id {${unitKinds.join('|')}} ID [--mixer]`);
  requireValue((unitKinds as string[]).includes(kind), `unknown unit kind: ${kind}`);
  const unitKind = kind as UnitKind;
  console.log(flag === '--mixer' ? etherplanMixer(deployEnvironment().name, unitKind, id) : parseUnitId(unitKind, id));
}
