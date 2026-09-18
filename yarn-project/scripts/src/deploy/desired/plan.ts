import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`;
  }
  throw new Error('A saved plan must contain only finite JSON values.');
}

export function json(value: unknown): Json {
  return JSON.parse(canonicalJson(value)) as Json;
}

export function digest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

const JsonSchema: z.ZodType<Json> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(JsonSchema),
    z.record(z.string(), JsonSchema),
  ]),
);
const DigestSchema = z.string().regex(/^[0-9a-f]{64}$/);
const NodeIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_./:-]*$/);
export const PhaseSchema = z.enum(['converge', 'approve-pcr0', 'publish', 'cutover', 'fund', 'frontend']);
export type Phase = z.infer<typeof PhaseSchema>;
const DeclarationSchema = z.strictObject({
  id: NodeIdSchema,
  kind: z.enum([
    'external',
    'l1-contract',
    'l1-binding',
    'l2-account',
    'l2-contract',
    'l2-binding',
    'artifact',
    'terraform',
    'service',
    'manifest',
    'frontend',
  ]),
  dependencies: z.array(NodeIdSchema),
  phase: PhaseSchema.optional(),
  inputs: JsonSchema,
  operation: z.enum(['read', 'converge', 'destroy', 'publish']),
});
export type Declaration = z.infer<typeof DeclarationSchema>;

const ObservationSchema = z.strictObject({
  state: JsonSchema,
  complete: z.boolean(),
  blocked: z.string().optional(),
  delta: JsonSchema,
  recoveryStates: z.array(JsonSchema).optional(),
  recoveryAfter: z.array(NodeIdSchema).optional(),
  applyGuard: JsonSchema.optional(),
});
export type Observation = z.infer<typeof ObservationSchema>;

const PlannedNodeSchema = z.strictObject({
  resource: DeclarationSchema,
  baseline: ObservationSchema,
});
export type PlannedNode = z.infer<typeof PlannedNodeSchema>;

const PlanBodySchema = z.strictObject({
  schema: z.literal(1),
  phase: PhaseSchema,
  environment: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
  desiredDigest: DigestSchema,
  implementationDigest: DigestSchema,
  createdAt: z.iso.datetime(),
  targets: z.array(NodeIdSchema),
  selected: z.array(NodeIdSchema),
  nodes: z.array(PlannedNodeSchema),
});
const SavedPlanSchema = PlanBodySchema.extend({ digest: DigestSchema });
export type SavedPlan = z.infer<typeof SavedPlanSchema>;

export function orderResources(resources: readonly Declaration[]): Declaration[] {
  const byId = new Map(resources.map(r => [r.id, r]));
  if (byId.size !== resources.length) {
    throw new Error('The desired graph contains duplicate resource IDs.');
  }
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: Declaration[] = [];
  const visit = (id: string): void => {
    if (visited.has(id)) {
      return;
    }
    const resource = byId.get(id);
    if (!resource) {
      throw new Error(`The desired graph references missing dependency '${id}'.`);
    }
    if (visiting.has(id)) {
      throw new Error(`The desired graph contains a dependency cycle at '${id}'.`);
    }
    visiting.add(id);
    for (const dependency of [...resource.dependencies].sort()) {
      visit(dependency);
    }
    visiting.delete(id);
    visited.add(id);
    ordered.push(resource);
  };
  for (const id of [...byId.keys()].sort()) {
    visit(id);
  }
  return ordered;
}

export function selectResources(
  resources: readonly Declaration[],
  targets: readonly string[],
  phase: Phase = 'converge',
): string[] {
  const ordered = orderResources(resources);
  const byId = new Map(ordered.map(r => [r.id, r]));
  const selected = new Set<string>();
  const include = (resource: Declaration): void => {
    if (selected.has(resource.id)) {
      return;
    }
    selected.add(resource.id);
    for (const dependency of resource.dependencies) {
      include(byId.get(dependency)!);
    }
  };
  const roots = targets.length ? targets : ordered.filter(r => (r.phase ?? 'converge') === phase).map(r => r.id);
  if (!roots.length) {
    throw new Error(`The desired graph has no resources in operation '${phase}'.`);
  }
  for (const target of roots) {
    if (!ordered.some(r => r.id === target || r.id.startsWith(`${target}/`))) {
      throw new Error(`Unknown target '${target}'.`);
    }
    const matches = ordered.filter(
      r => (r.id === target || r.id.startsWith(`${target}/`)) && (r.phase ?? 'converge') === phase,
    );
    if (!matches.length) {
      throw new Error(`Target '${target}' has no resources in operation '${phase}'. Select the matching operation.`);
    }
    matches.forEach(include);
  }
  return ordered.filter(r => selected.has(r.id)).map(r => r.id);
}

export function savePlan(
  input: Omit<SavedPlan, 'schema' | 'digest' | 'createdAt' | 'selected' | 'phase'> & { phase?: Phase },
  createdAt = new Date().toISOString(),
): SavedPlan {
  const byId = new Map(input.nodes.map(n => [n.resource.id, n]));
  const ordered = orderResources(input.nodes.map(n => n.resource));
  const body = PlanBodySchema.parse({
    ...input,
    schema: 1,
    phase: input.phase ?? 'converge',
    createdAt,
    selected: selectResources(ordered, input.targets, input.phase),
    nodes: ordered.map(r => byId.get(r.id)),
  });
  return { ...body, digest: digest(body) };
}

export function readPlan(file: string): SavedPlan {
  const plan = SavedPlanSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  const { digest: recorded, ...body } = plan;
  if (digest(body) !== recorded) {
    throw new Error('The saved plan checksum does not match its contents. Generate a new plan.');
  }
  if (
    !isDeepStrictEqual(
      selectResources(
        plan.nodes.map(n => n.resource),
        plan.targets,
        plan.phase,
      ),
      plan.selected,
    )
  ) {
    throw new Error('The saved plan selection does not include exactly the target dependency closure.');
  }
  return plan;
}

export function writePlan(file: string, plan: SavedPlan): void {
  writeFileSync(file, `${JSON.stringify(plan, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}

export function assertApplicable(plan: SavedPlan): void {
  const selected = new Set(plan.selected);
  const blocked = plan.nodes.filter(
    n =>
      selected.has(n.resource.id) &&
      (n.baseline.blocked ||
        (n.resource.operation === 'read' && !n.baseline.complete) ||
        ((n.resource.phase ?? 'converge') !== plan.phase && !n.baseline.complete)),
  );
  if (blocked.length) {
    throw new Error(
      `The selected plan is blocked:\n${blocked.map(n => `  ${n.resource.id}: ${n.baseline.blocked ?? 'The external resource does not satisfy its postconditions.'}`).join('\n')}`,
    );
  }
}

export function assertPlanFresh(plan: SavedPlan, current: SavedPlan): void {
  if (
    plan.phase !== current.phase ||
    plan.environment !== current.environment ||
    plan.desiredDigest !== current.desiredDigest ||
    plan.implementationDigest !== current.implementationDigest
  ) {
    throw new Error('The desired state or deployment implementation changed. Generate a new plan.');
  }
  if (
    !isDeepStrictEqual(
      plan.nodes.map(n => n.resource),
      current.nodes.map(n => n.resource),
    )
  ) {
    throw new Error('The resolved deployment graph changed. Generate a new plan.');
  }
  const selected = new Set(plan.selected);
  for (let index = 0; index < plan.nodes.length; index++) {
    const previous = plan.nodes[index];
    const observed = current.nodes[index].baseline;
    if (observed.blocked && selected.has(previous.resource.id)) {
      throw new Error(`${previous.resource.id} is now blocked: ${observed.blocked}`);
    }
    if (previous.baseline.complete && !observed.complete && selected.has(previous.resource.id)) {
      throw new Error(`${previous.resource.id} no longer satisfies its postconditions. Generate a new plan.`);
    }
    const guardMatches =
      !selected.has(previous.resource.id) || isDeepStrictEqual(previous.baseline.applyGuard, observed.applyGuard);
    if (guardMatches && isDeepStrictEqual(previous.baseline.state, observed.state)) {
      continue;
    }
    if (
      selected.has(previous.resource.id) &&
      previous.resource.operation !== 'read' &&
      !previous.baseline.complete &&
      observed.complete
    ) {
      continue;
    }
    const constructorProgress = previous.baseline.recoveryAfter?.some(id => {
      const before = plan.nodes.find(n => n.resource.id === id);
      const after = current.nodes.find(n => n.resource.id === id);
      return selected.has(id) && before && !before.baseline.complete && after?.baseline.complete;
    });
    if (
      guardMatches &&
      (previous.baseline.recoveryAfter?.length ? constructorProgress : selected.has(previous.resource.id)) &&
      previous.baseline.recoveryStates?.some(state => isDeepStrictEqual(state, observed.state))
    ) {
      continue;
    }
    throw new Error(`${previous.resource.id} changed outside the saved plan. Generate a new plan.`);
  }
}

export function formatPlan(plan: SavedPlan): string {
  const selected = new Set(plan.selected);
  return [
    `Environment: ${plan.environment}`,
    `Operation: ${plan.phase}`,
    `Plan: ${plan.digest}`,
    ...plan.nodes.map(({ resource, baseline }) => {
      const action = baseline.blocked ? 'BLOCKED' : baseline.complete ? 'keep' : resource.operation;
      return `${selected.has(resource.id) ? '*' : ' '} ${action.padEnd(9)} ${resource.id}\n    ${baseline.blocked ?? canonicalJson(baseline.delta)}`;
    }),
  ].join('\n');
}
