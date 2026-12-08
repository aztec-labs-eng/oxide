import type { ModuleInstance, Plan } from 'etherplan';
import { readFileSync } from 'node:fs';

import { parseJson, record, requireValue } from '../lib/commands.js';

type Json = Record<string, unknown>;

// The plan resources of one module instance. Each resource has the ID that it has in its module, such as
// contract:portalFactory, because the checks of a unit name its resources with these IDs.
function unitResources(plan: Plan, instance: ModuleInstance): Json[] {
  return Object.entries(instance.resources).flatMap(([kind, ids]) =>
    Object.entries(ids).map(([name, id]) => {
      const resource = plan.resources.find(item => item.id === id);
      requireValue(resource, `the plan has no ${id}`);
      return { ...resource, id: `${kind}:${name}` };
    }),
  );
}

function requireReused(resources: Json[], reason: string): void {
  for (const resource of resources)
    requireValue(resource.action === 'reuse', `${String(resource.id)} would ${String(resource.action)}; ${reason}`);
}

// Etherplan retires a recorded resource that the root does not declare: it removes the record and keeps the contract.
// A unit of the root can drop a contract that its module no longer has, such as the ProverSubsidy of a bridge. A unit
// cannot leave the root: a retired resource must have the ID prefix of a module instance that the plan still has.
function requireRetirementsInRoot(plan: Plan): void {
  if (!('retirements' in plan)) return;
  const prefixes = (plan.modules?.instances ?? []).flatMap(instance =>
    Object.entries(instance.resources).flatMap(([kind, ids]) =>
      Object.entries(ids).map(([name, id]) =>
        id.endsWith(name) ? id.slice(kind.length + 1, id.length - name.length) : '',
      ),
    ),
  );
  for (const retired of plan.retirements) {
    const body = retired.id.slice(retired.id.indexOf(':') + 1);
    requireValue(
      prefixes.some(prefix => prefix && body.startsWith(prefix)),
      `${retired.id} would retire with its unit; a unit cannot leave the root`,
    );
  }
}

// The checks between the plan and the apply of the deployment root. `inputs` is the evidence of prepare_root_inputs.
// A unit that has a revision keeps the contracts that are fixed for its ID. Etherplan refuses pipeline plans with
// conflicts or unverified resources.
export function requireRootPlan(plan: Plan, inputs: Json): void {
  const factory = record(inputs.bridgeFactory, 'evidence of the bridge factory');
  const bridges = record(inputs.bridges, 'evidence of the bridges');
  for (const instance of plan.modules?.instances ?? []) {
    const [module, index, ...nested] = instance.path;
    if (nested.length > 0) continue;
    const key = typeof index === 'object' ? index.key : '';
    const resources = unitResources(plan, instance);
    try {
      if (module === 'bridgeFactory' && factory.previous) {
        requireReused(resources, 'every bridge factory value is fixed, so a change needs a new bridge factory ID');
      } else if (module === 'portal' && record(bridges[key], `evidence of bridge ${key}`).previous) {
        requireReused(resources, 'the Portal is fixed for this bridge, so a change needs a new bridge ID');
      }
    } catch (error) {
      throw new Error(`${String(module)}${key && `[${key}]`}: ${(error as Error).message}`);
    }
  }
  requireRetirementsInRoot(plan);
  const addresses = plan.resources
    .filter(resource => resource.id.startsWith('contract:'))
    .map(resource => resource.address.toLowerCase());
  requireValue(new Set(addresses).size === addresses.length, 'the plan has duplicate contract addresses');
}

// check_root_plan PLAN_JSON INPUTS_JSON
export function checkRootPlan(args: string[]): void {
  const [planFile, inputsFile, ...extra] = args;
  requireValue(planFile && inputsFile && extra.length === 0, 'usage: check_root_plan PLAN_JSON INPUTS_JSON');
  const plan = record(parseJson(readFileSync(planFile), 'root plan'), 'root plan') as unknown as Plan;
  requireValue(
    Array.isArray(plan.resources) && Array.isArray(plan.modules?.instances),
    'the root plan has no module resources',
  );
  requireRootPlan(plan, record(parseJson(readFileSync(inputsFile), 'root inputs'), 'root inputs'));
  console.log(`Root plan ${plan.planHash} keeps the fixed contracts of each unit that has a revision`);
}
