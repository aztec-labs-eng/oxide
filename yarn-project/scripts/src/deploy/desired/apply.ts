import { type PlannedNode, type SavedPlan, assertApplicable, assertPlanFresh, savePlan } from './plan.js';
import type { Resources } from './resources.js';

export async function applyResources(
  plan: SavedPlan,
  resources: Resources,
  identity: Pick<SavedPlan, 'environment' | 'desiredDigest' | 'implementationDigest'>,
  log: (line: string) => void = console.log,
  checkInputs: () => void = () => {},
): Promise<void> {
  assertApplicable(plan);
  const observed = await resources.observe();
  const current = () => savePlan({ ...identity, phase: plan.phase, targets: plan.targets, nodes: observed });
  assertPlanFresh(plan, current());
  const byId = new Map(observed.map(node => [node.resource.id, node]));
  const update = async (id: string): Promise<PlannedNode> => {
    const node = byId.get(id)!;
    node.baseline = await resources.byId.get(id)!.observe();
    return node;
  };
  for (const id of plan.selected) {
    const resource = resources.byId.get(id)!;
    const dependencies = new Set<string>();
    const visit = (dependency: string): void => {
      if (dependencies.has(dependency)) {
        return;
      }
      for (const parent of resources.byId.get(dependency)!.declaration.dependencies) {
        visit(parent);
      }
      dependencies.add(dependency);
    };
    resource.declaration.dependencies.forEach(visit);
    for (const dependency of dependencies) {
      const node = await update(dependency);
      if (!node.baseline.complete || node.baseline.blocked) {
        throw new Error(`${id} requires completed dependency ${dependency}.`);
      }
    }
    const node = await update(id);
    assertPlanFresh(plan, current());
    if (node.baseline.complete) {
      log(`keep ${id}`);
      continue;
    }
    if (!resource.apply || resource.declaration.operation === 'read') {
      throw new Error(`${id} has no apply operation.`);
    }
    checkInputs();
    log(`${resource.declaration.operation} ${id}`);
    await resource.apply();
    const after = await update(id);
    if (!after.baseline.complete || after.baseline.blocked) {
      throw new Error(`${id} did not satisfy its postconditions. Retry the saved plan after inspecting the resource.`);
    }
  }
}
