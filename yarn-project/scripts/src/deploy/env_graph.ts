import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import type { Env } from '@oxide/deploy-lib/state.js';

import { preconditions as l2Preconditions } from './deploy_l2_token.js';
import { preconditions as registerPreconditions } from './register_enclave.js';
import { preconditions as fleetPreconditions } from './steps/enclave_fleet.js';
import { preconditions as ensPreconditions } from './steps/ens.js';
import { preconditions as fundSubsidiesPreconditions } from './steps/fund_subsidies.js';
import { preconditions as l1Preconditions } from './steps/l1.js';
import { preconditions as cutoverPreconditions } from './steps/resolver_cutover.js';
import { preconditions as signupPreconditions } from './steps/resolver_signup.js';
import { preconditions as publishPreconditions } from './steps/version_manifest.js';

/**
 * Bringing an environment up is a graph, and until now it lived in a runbook. Ordering is the one thing the
 * units must not know — a unit that encodes it ends up blocking on a different deployable, which is how the
 * FPC funding came to sit inside the protocol — so it is declared here instead, as data.
 *
 * One row per node, because the topology is the point. The unit, the version scope and the flags are derived
 * from the id and the command rather than restated, so there is no second field to disagree with the first.
 *
 * This is the descriptive half. Nothing here applies anything: `plan` walks the graph, evaluates every node's
 * preconditions and reports them together, which is the check the 2026-08-16 run discovered serially over
 * hours. Walking it to apply, and inverting it to tear down, come after the description is proven right.
 */

export type Preconditions = (opts: { env: Env; version?: string }) => Precondition[];

/** `resolver apply` runs both steps that read the env's contracts, so it declares what the two of them need. */
const resolverApply: Preconditions = ({ env }) => [...ensPreconditions({ env }), ...signupPreconditions({ env })];

/** Per release rather than per environment, so a plan with no `--version` lists these and moves on. */
const PER_VERSION = /^(protocol:|relayer:|env:fund-fpc$|resolver:cutover$)/;

/** `id` is `<unit>:<operation>`; `command` is what follows `oxide`, minus the env and version flags. */
type Row = [id: string, needs: string[], command: string, preconditions?: Preconditions];

const ROWS: Row[] = [
  ['bootstrap:protocol', [], 'bootstrap --tree oxide'],
  ['bootstrap:resolver', [], 'bootstrap --tree resolver'],
  ['bootstrap:relayer', [], 'bootstrap --tree relayer'],
  ['env:secrets', ['bootstrap:protocol', 'bootstrap:resolver', 'bootstrap:relayer'], 'secrets'],
  ['env:contracts', ['env:secrets'], 'contracts'],
  ['resolver:contracts', ['env:contracts'], 'resolver contracts'],
  ['resolver:apply', ['resolver:contracts'], 'resolver apply', resolverApply],
  ['protocol:01-l1', ['env:contracts'], 'version deploy --only 01-l1', l1Preconditions],
  ['protocol:02-l2', ['protocol:01-l1'], 'version deploy --only 02-l2', l2Preconditions],
  ['protocol:03-enclave-fleet', ['protocol:02-l2'], 'version deploy --only 03-enclave-fleet', fleetPreconditions],
  ['protocol:04-register', ['protocol:03-enclave-fleet'], 'version deploy --only 04-register', registerPreconditions],
  [
    'protocol:05-fund-subsidies',
    ['protocol:01-l1'],
    'version deploy --only 05-fund-subsidies',
    fundSubsidiesPreconditions,
  ],
  ['protocol:06-smoke', ['protocol:04-register'], 'version deploy --only 06-smoke'],
  ['protocol:07-publish', ['protocol:06-smoke'], 'version deploy --only 07-publish', publishPreconditions],
  ['relayer:seed', ['bootstrap:relayer'], 'relayer seed --relayer-key 0x…'],
  ['relayer:apply', ['relayer:seed', 'protocol:04-register'], 'relayer apply'],
  ['env:fund-fpc', ['relayer:apply', 'protocol:05-fund-subsidies'], 'env fund-fpc'],
  ['resolver:cutover', ['protocol:07-publish', 'resolver:apply'], 'resolver cutover', cutoverPreconditions],
];

export interface GraphNode {
  /** `<unit>:<operation>`, the name a `--from`/`--only` takes. */
  id: string;
  unit: string;
  /** Node ids that must be complete first. */
  needs: readonly string[];
  /** Per release, so it needs a `--version`. */
  perVersion: boolean;
  /** Its command needs a value only a person has, so a walk names it and stops rather than inventing one. */
  manual: boolean;
  preconditions?: Preconditions;
  /** The command an operator runs, with this environment and version already in it. */
  commandFor(env: Env, version?: string): string;
}

/** Flags go after the verb and its subcommand, before whatever the row already carries. */
function render(command: string, id: string, env: Env, version?: string): string {
  const words = command.split(' ');
  const verb = words.filter((w, i) => !w.startsWith('--') && (i === 0 || !words[i - 1].startsWith('--')));
  const flags = words.slice(verb.length);
  const scoped = PER_VERSION.test(id) ? [`--env ${env}`, `--version ${version ?? '<v>'}`] : [`--env ${env}`];
  return ['oxide', ...verb, ...scoped, ...flags].join(' ');
}

export const ENV_GRAPH: readonly GraphNode[] = ROWS.map(([id, needs, command, preconditions]) => ({
  id,
  unit: id.split(':')[0],
  needs,
  perVersion: PER_VERSION.test(id),
  // The ellipsis in a row's command is the mark of an operator-supplied secret, so it is also the test.
  manual: command.includes('…'),
  preconditions,
  commandFor: (env: Env, version?: string) => render(command, id, env, version),
}));

/**
 * The graph in dependency order, and the depth of each node. Kahn's algorithm rather than the declaration
 * order, so a mis-declared edge surfaces as a cycle here instead of as a deploy that runs in the wrong order.
 */
export function topologicalOrder(graph: readonly GraphNode[] = ENV_GRAPH): { node: GraphNode; depth: number }[] {
  const byId = new Map(graph.map(n => [n.id, n]));
  for (const node of graph) {
    for (const need of node.needs) {
      if (!byId.has(need)) {
        throw new Error(`${node.id} needs '${need}', which is not a node.`);
      }
    }
  }
  const depth = new Map<string, number>();
  const ordered: { node: GraphNode; depth: number }[] = [];
  let remaining = [...graph];
  while (remaining.length > 0) {
    const ready = remaining.filter(n => n.needs.every(need => depth.has(need)));
    if (ready.length === 0) {
      throw new Error(`cycle in the env graph among: ${remaining.map(n => n.id).join(', ')}`);
    }
    for (const node of ready) {
      const d = node.needs.length === 0 ? 0 : Math.max(...node.needs.map(need => depth.get(need)! + 1));
      depth.set(node.id, d);
      ordered.push({ node, depth: d });
    }
    remaining = remaining.filter(n => !depth.has(n.id));
  }
  return ordered.sort((a, b) => a.depth - b.depth || a.node.id.localeCompare(b.node.id));
}

/**
 * Nodes grouped into the sets that can run together: a wave has no edges between its members. The three
 * bootstrap trees are one such set, proven on 2026-08-15 to converge in parallel — separate state prefixes and
 * per-key S3 locks, no contention.
 */
export function wavesOf(nodes: readonly GraphNode[], graph: readonly GraphNode[] = ENV_GRAPH): GraphNode[][] {
  const wanted = new Set(nodes.map(n => n.id));
  for (const node of nodes) {
    if (!graph.some(g => g.id === node.id)) {
      throw new Error(`${node.id} is not in the graph.`);
    }
  }
  // Walked in topological order rather than the caller's, so a wave reads the same here as it does in `plan`.
  const grouped = new Map<number, GraphNode[]>();
  for (const { node, depth } of topologicalOrder(graph)) {
    if (wanted.has(node.id)) {
      grouped.set(depth, [...(grouped.get(depth) ?? []), node]);
    }
  }
  return [...grouped.entries()].sort((a, b) => a[0] - b[0]).map(([, group]) => group);
}
