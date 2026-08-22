import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import type { Env } from '@oxide/deploy-lib/state.js';

import { preconditions as fleetPreconditions } from './steps/enclave_fleet.js';
import { preconditions as ensPreconditions } from './steps/ens.js';
import { preconditions as registerPreconditions } from './steps/fleet_launch.js';
import { preconditions as fundSubsidiesPreconditions } from './steps/fund_subsidies.js';
import { preconditions as l2Preconditions } from './steps/l2_contracts.js';
import { preconditions as l1Preconditions } from './steps/portal_contracts.js';
import { preconditions as publishPreconditions } from './steps/publish_version.js';
import { preconditions as cutoverPreconditions } from './steps/resolver_cutover.js';
import { preconditions as signupPreconditions } from './steps/resolver_record.js';
import { preconditions as broadcasterPreconditions } from './steps/sipa_broadcaster.js';

/**
 * Bringing an environment up is a graph, and until now it lived in a runbook. Ordering is the one thing the
 * units must not know — a unit that encodes it ends up blocking on a different deployable, which is how the
 * FPC funding came to sit inside the protocol — so it is declared here instead, as data.
 *
 * One row per node, because the topology is the point. The unit, the version scope and the flags are derived
 * from the id and the command rather than restated, so there is no second field to disagree with the first.
 *
 * `plan`, `apply` and `destroy` all walk this, so a missing edge is a wave that runs two nodes concurrently
 * when one feeds the other. Declare an edge wherever a node reads state another node writes.
 */

export type Preconditions = (opts: { env: Env; version?: string }) => Precondition[];

/** `resolver apply` runs both steps that read the env's contracts, so it declares what the two of them need. */
const resolverApply: Preconditions = ({ env }) => [...ensPreconditions({ env }), ...signupPreconditions({ env })];

/** Its own node: the broadcaster is one per rollup, so it neither takes a version nor waits for one. */
const sipaBroadcaster: Preconditions = ({ env }) => broadcasterPreconditions({ env });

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
  // No protocol edge and no version: the contract takes no constructor args and every version-specific address
  // travels per call. It needs the env's Aztec node, which `resolver contracts` persists.
  ['resolver:sipa-broadcaster', ['resolver:contracts'], 'resolver apply --only sipa-broadcaster', sipaBroadcaster],
  // The Pool binds the AccountRegistry immutably, so the resolver's contracts precede the protocol's.
  [
    'protocol:portal-contracts',
    ['env:contracts', 'resolver:contracts'],
    'version deploy --only portal-contracts',
    l1Preconditions,
  ],
  ['protocol:l2-contracts', ['protocol:portal-contracts'], 'version deploy --only l2-contracts', l2Preconditions],
  ['protocol:enclave-fleet', ['protocol:l2-contracts'], 'version deploy --only enclave-fleet', fleetPreconditions],
  ['protocol:fleet-launch', ['protocol:enclave-fleet'], 'version deploy --only fleet-launch', registerPreconditions],
  [
    'protocol:fund-subsidies',
    ['protocol:portal-contracts'],
    'version deploy --only fund-subsidies',
    fundSubsidiesPreconditions,
  ],
  ['protocol:smoke', ['protocol:fleet-launch'], 'version deploy --only smoke'],
  ['protocol:publish-version', ['protocol:smoke'], 'version deploy --only publish-version', publishPreconditions],
  ['relayer:seed', ['bootstrap:relayer'], 'relayer seed --relayer-key 0x…'],
  // The relayer pages the broadcaster's logs for deposits and L1 operations, so it waits on the resolver for
  // its feed rather than on the protocol.
  ['relayer:apply', ['relayer:seed', 'protocol:fleet-launch', 'resolver:sipa-broadcaster'], 'relayer apply'],
  ['env:fund-fpc', ['relayer:apply', 'protocol:fund-subsidies'], 'env fund-fpc'],
  [
    'resolver:cutover',
    ['protocol:publish-version', 'resolver:apply', 'resolver:sipa-broadcaster'],
    'resolver cutover',
    cutoverPreconditions,
  ],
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
