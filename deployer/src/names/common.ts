import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { resolve } from '../lib/aws_param_helpers.js';
import { address, bytes32, output, parseJson, record, requireValue, stringField } from '../lib/commands.js';
import { catalogPath, publishCatalogFile } from '../lib/s3_catalog_store.js';
import { type UnitKind, parseUnitId } from '../lib/unit_id.js';
import { unitDirectory } from '../lib/unit_record.js';

type Json = Record<string, unknown>;

export const zeroAddress = `0x${'0'.repeat(40)}`;

export function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

export function readJson(file: string, what: string): Json {
  return record(parseJson(readFileSync(file), what), what);
}

// Etherplan variables, one literal assignment per line. JSON literals are valid in the Etherplan HCL subset.
export function ethpvars(values: Json): string {
  return (
    Object.entries(values)
      .filter(([, value]) => value !== undefined)
      .map(([name, value]) => `${name} = ${JSON.stringify(value)}`)
      .join('\n') + '\n'
  );
}

// The name contracts' owner. It also approves name claims and signs the resolver operator entry, so every name
// unit of an environment uses the same one.
export function nameOwner(environment: string): string {
  return stringField(resolve(environment, undefined, ['NAME_OWNER']).get('NAME_OWNER')!.value, 'NAME_OWNER', address);
}

// The address that owns the resolver operator entry. Users' records name it, so an environment that takes over an
// earlier pipeline's users sets it to that pipeline's operator. It defaults to the name owner.
export function resolverOperator(environment: string): string {
  return stringField(
    resolve(environment, undefined, ['RESOLVER_OPERATOR']).get('RESOLVER_OPERATOR')!.value,
    'RESOLVER_OPERATOR',
    address,
  );
}

// The NameRegistry's domain owner, which signs name claims and registration terms. It defaults to the name owner.
export function domainOwner(environment: string): string {
  return stringField(
    resolve(environment, undefined, ['DOMAIN_OWNER']).get('DOMAIN_OWNER')!.value,
    'DOMAIN_OWNER',
    address,
  );
}

export function liveCodeHash(at: string, rpcUrl: string): string {
  return stringField(output('cast', ['codehash', at, '--rpc-url', rpcUrl]), `code hash for ${at}`, bytes32);
}

export function liveCall(rpcUrl: string, at: string, signature: string, args: string[] = []): string {
  return output('cast', ['call', at, signature, ...args, '--rpc-url', rpcUrl]);
}

// The addresses that changed between two contract maps, for a receipt's `replaced`.
export function replacedContracts(previous: Json | undefined, next: Record<string, string>): Json {
  if (!previous) return {};
  return Object.fromEntries(
    Object.entries(next)
      .filter(
        ([name, at]) => typeof previous[name] === 'string' && String(previous[name]).toLowerCase() !== at.toLowerCase(),
      )
      .map(([name, at]) => [name, { from: previous[name], to: at }]),
  );
}

const unitKindsByName: Record<string, UnitKind> = {
  accounts: 'accounts',
  'name-core': 'nameCore',
  'forwarding-table': 'forwardingTable',
  operator: 'operator',
};

// publish_names_plan PLAN_FILE BUCKET ENVIRONMENT UNIT ID STAGE: keeps a reviewed plan beside the unit's revisions.
export function publishNamesPlan(args: string[]): void {
  const [file, bucket, environment, unit, id, stage, ...extra] = args;
  requireValue(
    file && bucket && environment && unit && id && stage && extra.length === 0,
    'usage: publish_names_plan PLAN_FILE BUCKET ENVIRONMENT {accounts|name-core|forwarding-table|operator} ID STAGE',
  );
  const kind = unitKindsByName[unit];
  requireValue(kind, `unknown name unit: ${unit}`);
  parseUnitId(kind, id);
  requireValue(/^[a-z][a-z0-9-]*$/.test(stage), 'invalid plan stage');
  const terraform = file.endsWith('.tfplan');
  const ref = publishCatalogFile(
    bucket,
    catalogPath(environment, `${unitDirectory(kind, id)}/plans/${stage}`),
    file,
    digest => `${digest}/${terraform ? 'terraform.tfplan' : 'plan.json'}`,
  );
  console.log(JSON.stringify(ref, null, 2));
}

// The contracts a plan may deploy once. After that a new address would orphan what lives in them: every name and
// account in the accounts contracts, and every SIPA address in the forwarding table. A change to them needs a new ID.
const permanentContracts: Partial<
  Record<'accounts' | 'name-core' | 'forwarding-table', { ids: string[]; reason: string }>
> = {
  accounts: {
    ids: ['contract:nameRegistry', 'contract:accountFactory'],
    reason:
      'the NameRegistry and account factory are fixed for this accounts ID, so changing them needs a new accounts ID',
  },
  'forwarding-table': {
    ids: ['contract:forwardingTable'],
    reason: 'every SIPA address commits to the table, so a new table needs a new forwarding-table ID',
  },
};

// Fails when a plan would replace a permanent contract that an earlier apply deployed.
export function requirePermanentContracts(
  project: 'accounts' | 'name-core' | 'forwarding-table',
  resources: Json[],
): void {
  const permanent = permanentContracts[project];
  if (!permanent) return;
  for (const resource of resources) {
    if (!permanent.ids.includes(String(resource.id)) || resource.action === 'reuse') continue;
    const observation = record(resource.observation ?? {}, 'observation');
    const comparison = record(observation.stateComparison ?? {}, 'state comparison');
    requireValue(
      comparison.previousAddress === undefined || comparison.previousAddress === null,
      `${String(resource.id)} would move from ${String(comparison.previousAddress)} to ${String(resource.address)}; ` +
        permanent.reason,
    );
  }
}
