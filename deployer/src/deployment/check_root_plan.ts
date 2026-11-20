import type { ModuleInstance, Plan } from 'etherplan';
import { readFileSync } from 'node:fs';

import { parseWithdrawalExecutorPins, requireBridgePlanMatchesPins } from '../bridge/withdrawal_executor_pins.js';
import { parseJson, record, requireValue } from '../lib/commands.js';
import { requirePermanentContracts } from '../names/common.js';
import {
  type AccountFactoryPins,
  type AdoptedAccountFactory,
  requirePlanMatchesPins,
} from '../resolver/account_factory_pins.js';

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

// The checks between the plan and the apply of the deployment root. `inputs` is the evidence of prepare_root_inputs.
// A unit that has a revision keeps the contracts that are fixed for its ID. A contract with a pinned runtime deploys
// only where, and as, its computed pins expect. A permanent name contract does not move. The preparation checks the
// pins of the features, and Etherplan makes no pipeline plan that has a conflict or an unverified resource.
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
      } else if (module === 'bridge') {
        const pins = record(bridges[key], `evidence of bridge ${key}`).pins;
        requireBridgePlanMatchesPins({ resources }, parseWithdrawalExecutorPins(pins));
      } else if (module === 'accounts') {
        const pins = record(record(inputs.accounts, 'evidence of the accounts').pins, 'account factory pins');
        requirePlanMatchesPins({ resources }, pins as AccountFactoryPins | AdoptedAccountFactory);
        requirePermanentContracts('accounts', resources);
      } else if (module === 'forwardingTable') {
        requirePermanentContracts('forwarding-table', resources);
      }
    } catch (error) {
      throw new Error(`${String(module)}${key && `[${key}]`}: ${(error as Error).message}`);
    }
  }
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
