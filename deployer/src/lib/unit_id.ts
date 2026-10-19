import { requireValue, stringField } from './commands.js';
import { deployEnvironment, environmentName } from './environment.js';

// One grammar for every unit ID: a lowercase DNS label, such as brg-v8 or brg-sky-v3.
// The environment is not part of an ID; tooling combines the two wherever uniqueness needs both (see unitScope).
// Terraform, shell and the registrar carry literal copies of this grammar, checked by test_unit_id.
export type UnitKind =
  | 'bridgeFactory'
  | 'bridge'
  | 'channel'
  | 'fleet'
  | 'relayer'
  | 'accounts'
  | 'nameCore'
  | 'forwardingTable'
  | 'operator'
  | 'feature'
  | 'entry';

// Default prefixes for the coordinated deployment workflow; callers may choose any valid ID.
export const unitPrefix: Record<UnitKind, string> = {
  bridgeFactory: 'bfc',
  bridge: 'brg',
  channel: 'chn',
  fleet: 'flt',
  relayer: 'rly',
  accounts: 'acc',
  nameCore: 'nc',
  forwardingTable: 'ftb',
  operator: 'rop',
  feature: 'fea',
  entry: 'dep',
};

export const unitKinds = Object.keys(unitPrefix) as UnitKind[];
export const maxUnitIdLength = 32;
export const unitIdPattern = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

export function parseUnitId(kind: UnitKind, value: unknown, what = `${kind} ID`): string {
  const id = stringField(value, what);
  requireValue(
    unitIdPattern.test(id) && id.length <= maxUnitIdLength,
    `${what} must be a lowercase DNS label, at most ${maxUnitIdLength} characters: ${id}`,
  );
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
  requireValue(
    kind && id && extra.length === 0 && (flag === undefined || flag === '--mixer'),
    `usage: unit_id {${unitKinds.join('|')}} ID [--mixer]`,
  );
  requireValue((unitKinds as string[]).includes(kind), `unknown unit kind: ${kind}`);
  const unitKind = kind as UnitKind;
  console.log(flag === '--mixer' ? etherplanMixer(deployEnvironment().name, unitKind, id) : parseUnitId(unitKind, id));
}
