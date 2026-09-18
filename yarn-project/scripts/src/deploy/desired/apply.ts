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
  // Observations can be shared by completed resources until an apply changes the deployment.
  // Every write still gets a fresh observation of its full dependency closure and its own guard.
  const observedSinceWrite = new Set(byId.keys());
  const update = async (id: string, force = false): Promise<PlannedNode> => {
    const node = byId.get(id)!;
    if (force || !observedSinceWrite.has(id)) {
      node.baseline = await resources.byId.get(id)!.observe();
      observedSinceWrite.add(id);
    }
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
    const checkDependencies = async (force = false) => {
      for (const dependency of dependencies) {
        const node = await update(dependency, force);
        if (!node.baseline.complete || node.baseline.blocked) {
          throw new Error(`${id} requires completed dependency ${dependency}.`);
        }
      }
    };
    let node = await update(id);
    if (node.baseline.complete) {
      await checkDependencies();
      assertPlanFresh(plan, current());
      log(`keep ${id}`);
      continue;
    }
    await checkDependencies(true);
    node = await update(id, true);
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
    observedSinceWrite.clear();
    await resource.apply();
    const after = await update(id);
    if (!after.baseline.complete || after.baseline.blocked) {
      throw new Error(`${id} did not satisfy its postconditions. Retry the saved plan after inspecting the resource.`);
    }
  }
}
