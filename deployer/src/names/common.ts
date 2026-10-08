import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { resolve } from '../lib/aws_param_helpers.js';
import { address, bytes32, output, parseJson, record, requireValue, root, stringField } from '../lib/commands.js';
import { catalogPath, publishCatalogFile } from '../lib/s3_catalog_store.js';
import { type UnitKind, parseUnitId } from '../lib/unit_id.js';
import { unitDirectory } from '../lib/unit_record.js';
import { type AccountFactoryPins, requirePlanMatchesPins } from '../resolver/account_factory_pins.js';

type Json = Record<string, unknown>;

// The Etherplan projects of the name units.
export const nameProjects = ['accounts', 'name-core'] as const;
export type NameProject = (typeof nameProjects)[number];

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

export type ReleaseOutput = { chainId: number; genesisHash: string; addresses: Record<string, string> };

// The addresses an Etherplan project's state records, checked against the live chain.
export function releaseAddresses(project: string, workspace: string, rpcUrl: string): ReleaseOutput {
  requireValue(/^[a-z][a-z0-9-]*$/.test(project), 'invalid Etherplan project');
  requireValue(/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(workspace), 'invalid Etherplan workspace');
  const directory = path.join(root, 'etherplan', project);
  const etherplan = path.join(root, 'node_modules/etherplan/dist/cli.js');
  const backend = output('bash', [
    path.join(root, 'deployer/bash/etherplan/etherplan_backend_config.sh'),
    project,
    workspace,
  ]);
  if (backend) process.env.AWS_REGION = output('jq', ['-er', '.region', backend]);
  const raw = output(
    process.execPath,
    [etherplan, 'output', '--workspace', workspace, ...(backend ? ['--backend', backend] : [])],
    directory,
  );
  const result = record(parseJson(raw, `${project} output`), `${project} output`);
  const chain = record(result.chain, `${project} chain`);
  const chainId = Number(chain.id);
  const genesisHash = stringField(chain.genesisHash, `${project} genesis hash`, bytes32);
  const addresses = Object.fromEntries(
    Object.entries(record(result.addresses, `${project} addresses`)).map(([id, value]) => [
      id,
      stringField(value, `${project} ${id}`, address),
    ]),
  );
  requireValue(
    Number.isInteger(chainId) && chainId === Number(output('cast', ['chain-id', '--rpc-url', rpcUrl])),
    `${project} state belongs to another L1 chain`,
  );
  requireValue(
    genesisHash.toLowerCase() === output('cast', ['block', '0', '--field', 'hash', '--rpc-url', rpcUrl]).toLowerCase(),
    `${project} state belongs to another L1 genesis block`,
  );
  return { chainId, genesisHash, addresses };
}

export function contractAddress(release: ReleaseOutput, id: string): string {
  return stringField(release.addresses[`contract:${id}`], `contract:${id}`, address);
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
      .filter(([name, at]) => typeof previous[name] === 'string' && String(previous[name]).toLowerCase() !== at.toLowerCase())
      .map(([name, at]) => [name, { from: previous[name], to: at }]),
  );
}

const unitKindsByName: Record<string, UnitKind> = { accounts: 'accounts', 'name-core': 'nameCore', operator: 'operator' };

// publish_names_plan PLAN_FILE BUCKET ENVIRONMENT UNIT ID STAGE: keeps a reviewed plan beside the unit's revisions.
export function publishNamesPlan(args: string[]): void {
  const [file, bucket, environment, unit, id, stage, ...extra] = args;
  requireValue(
    file && bucket && environment && unit && id && stage && extra.length === 0,
    'usage: publish_names_plan PLAN_FILE BUCKET ENVIRONMENT {accounts|name-core|operator} ID STAGE',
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

function planResources(file: string): Json[] {
  const plan = readJson(file, 'Etherplan plan');
  requireValue(Array.isArray(plan.resources), 'Etherplan plan has no resource list');
  return plan.resources.map(value => record(value, 'planned resource'));
}

// The accounts contracts that names and accounts live in. A plan may deploy them once; after that a new address
// would orphan every name and account, so a change to them needs a new accounts ID.
const permanentAccountsContracts = ['contract:nameRegistry', 'contract:accountFactory'];

// Fails when an accounts plan would replace a permanent contract that an earlier apply deployed.
export function requirePermanentAccountsContracts(resources: Json[]): void {
  for (const resource of resources) {
    if (!permanentAccountsContracts.includes(String(resource.id)) || resource.action === 'reuse') continue;
    const observation = record(resource.observation ?? {}, 'observation');
    const comparison = record(observation.stateComparison ?? {}, 'state comparison');
    requireValue(
      comparison.previousAddress === undefined || comparison.previousAddress === null,
      `${String(resource.id)} would move from ${String(comparison.previousAddress)} to ${String(resource.address)}; ` +
        'the NameRegistry and account factory are fixed for this accounts ID, so changing them needs a new accounts ID',
    );
  }
}

// review_names_plan PROJECT PLAN_JSON [ACCOUNT_FACTORY_PINS_JSON]: a plan may deploy, replace and call anything except
// the permanent accounts contracts, but never with a conflict or unproven state, and every contract has one address
// of its own.
export function reviewNamesPlan(args: string[]): void {
  const [project, file, pinsFile, ...extra] = args;
  requireValue(
    project && file && extra.length === 0 && (nameProjects as readonly string[]).includes(project) &&
      (project === 'accounts') === Boolean(pinsFile),
    'usage: review_names_plan {accounts|name-core} PLAN_JSON [ACCOUNT_FACTORY_PINS_JSON]',
  );
  const plan = readJson(file, 'Etherplan plan');
  if (pinsFile) requirePlanMatchesPins(plan, readJson(pinsFile, 'account factory pins') as AccountFactoryPins);
  const resources = planResources(file);
  if (project === 'accounts') requirePermanentAccountsContracts(resources);
  const blocked = resources.filter(value => ['conflict', 'unverified'].includes(String(value.action)));
  requireValue(
    blocked.length === 0,
    `${project} plan cannot be applied: ${blocked
      .map(value => {
        const observation = record(value.observation ?? {}, 'observation');
        const reasons = Array.isArray(observation.reasons) ? observation.reasons.join('; ') : '';
        return `${String(value.id)} is ${String(value.action)}${reasons ? ` (${reasons})` : ''}`;
      })
      .join(', ')}`,
  );
  const contracts = resources.filter(value => String(value.id).startsWith('contract:'));
  const addresses = contracts.map(value => stringField(value.address, `${String(value.id)} address`, address).toLowerCase());
  requireValue(new Set(addresses).size === addresses.length, `${project} plan has duplicate contract addresses`);
  console.log(
    JSON.stringify(
      {
        project,
        planHash: plan.planHash,
        changes: resources
          .filter(value => value.action !== 'reuse')
          .map(value => ({ id: value.id, action: value.action, address: value.address })),
        warnings: plan.warnings,
      },
      null,
      2,
    ),
  );
}

// verify_names_repeat_plan PROJECT PLAN_JSON: after apply, a fresh plan reuses everything.
export function verifyNamesRepeatPlan(args: string[]): void {
  const [project, file, ...extra] = args;
  requireValue(project && file && extra.length === 0, 'usage: verify_names_repeat_plan PROJECT PLAN_JSON');
  const pending = planResources(file).filter(value => value.action !== 'reuse');
  requireValue(
    pending.length === 0,
    `${project} still plans ${pending.map(value => `${String(value.id)} (${String(value.action)})`).join(', ')}`,
  );
  console.log(`${project} repeat plan reuses every contract and call`);
}

// The calls that repoint an existing binding, and the variable holding the value they expect before the call.
export const repointableCalls: Record<NameProject, Record<string, string>> = {
  accounts: {},
  'name-core': {
    'call:setRegistrationController': 'previousRegistrationController',
    'call:setResolver': 'previousResolver',
    'call:setDepositConfig': 'previousDepositConfig',
  },
};

function lower(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(lower);
  return typeof value === 'string' ? value.toLowerCase() : value;
}

// Name-core's bless calls and the contract each one blesses.
export const blessCalls: Record<string, 'depositSIPA' | 'registrationSIPA' | 'updateMetadataSIPA'> = {
  'call:blessDepositSIPA': 'depositSIPA',
  'call:blessRegistrationSIPA': 'registrationSIPA',
  'call:blessUpdateMetadataSIPA': 'updateMetadataSIPA',
};

// names_plan_inputs PROJECT PLAN_JSON RECORDED_CALLS_JSON OUTPUT_VARS [FACTORY_JSON]: a repoint call conflicts when
// its getter holds an earlier value instead of the zero value. When that value is the one the current receipt
// recorded, the call may repoint it, and the next plan expects it. A bless conflicts when its Portal and intent
// already point at an implementation; when that is the one the receipt recorded, a new SIPA implementation needs
// a new SIPAFactory, so the next plan raises sipaFactoryGeneration. Any other value means state moved outside the
// deployer. Values found by earlier passes over the same release (OUTPUT_VARS.json) are kept.
export function namesPlanInputs(args: string[]): void {
  const [project, file, recordedFile, out, factoryFile, ...extra] = args;
  requireValue(
    project && file && recordedFile && out && extra.length === 0 && (nameProjects as readonly string[]).includes(project),
    'usage: names_plan_inputs {accounts|name-core} PLAN_JSON RECORDED_CALLS_JSON OUTPUT_VARS [FACTORY_JSON]',
  );
  const calls = repointableCalls[project as NameProject];
  const recorded = readJson(recordedFile, 'recorded call values');
  const factory = factoryFile ? readJson(factoryFile, 'SIPAFactory state') : undefined;
  const earlier = `${out}.json`;
  const values: Json = existsSync(earlier) ? readJson(earlier, 'earlier plan inputs') : {};
  for (const resource of planResources(file)) {
    const blessed = blessCalls[String(resource.id)];
    if (blessed && factory && resource.action === 'conflict') {
      const observation = record(resource.observation ?? {}, `${String(resource.id)} observation`);
      const binding = Array.isArray(observation.bindingChecks)
        ? record(observation.bindingChecks[0] ?? {}, `${String(resource.id)} binding`)
        : {};
      if (binding.observed !== 'other') continue;
      const implementations = record(factory.blessed ?? {}, 'blessed implementations');
      requireValue(
        typeof binding.actual === 'string' &&
          typeof implementations[String(resource.id)] === 'string' &&
          binding.actual.toLowerCase() === String(implementations[String(resource.id)]).toLowerCase(),
        `${String(resource.id)} finds ${blessed}'s slot holding ${JSON.stringify(binding.actual)}, not the ` +
          `implementation the current receipt recorded; it changed outside the deployer`,
      );
      const generation = Number(factory.generation ?? 0) + 1;
      values.sipaFactoryGeneration = Math.max(Number(values.sipaFactoryGeneration ?? 0), generation);
      continue;
    }
    if (!(String(resource.id) in calls)) continue;
    const variable = calls[String(resource.id)]!;
    if (resource.action !== 'conflict') continue;
    const observation = record(resource.observation ?? {}, `${String(resource.id)} observation`);
    const binding = Array.isArray(observation.bindingChecks)
      ? record(observation.bindingChecks[0] ?? {}, `${String(resource.id)} binding`)
      : {};
    if (binding.observed !== 'other') continue;
    const name = String(resource.id).slice('call:'.length);
    requireValue(
      name in recorded,
      `${String(resource.id)} reads ${JSON.stringify(binding.actual)}, but no receipt recorded a value for it`,
    );
    requireValue(
      JSON.stringify(lower(binding.actual)) === JSON.stringify(lower(recorded[name])),
      `${String(resource.id)} reads ${JSON.stringify(binding.actual)} on chain, but the current receipt recorded ` +
        `${JSON.stringify(recorded[name])}; it changed outside the deployer`,
    );
    values[variable] = binding.actual;
  }
  writeFileSync(out, ethpvars(values), { mode: 0o600 });
  writeFileSync(earlier, `${JSON.stringify(values, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify(values, null, 2));
}
