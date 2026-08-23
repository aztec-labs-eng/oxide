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

/**
 * Per release rather than per environment, so a plan with no `--version` lists these and moves on. Read from
 * the command, not the id: the unit a node belongs to no longer decides its scope now that the protocol owns
 * an env-scoped node, but a command either takes a `--version` or it does not.
 */
const PER_VERSION = /^(version |relayer |env fund-fpc$|resolver cutover$)/;

/**
 * What undoes a node: the command that removes what it made, `none` where there is nothing to remove, or
 * `missing` where it leaves something behind and no command removes it. Declared per node so that adding one
 * is a decision rather than an omission — `infra/resolver/services` sat in no destroy wave until a teardown
 * found it by hand.
 */
export type Inverse = string | { none: string } | { missing: string };

/** One `version teardown` undoes every protocol node and the relayer host at once, so those rows share it. */
const TEARDOWN = 'version teardown --complete';

/** `id` is `<unit>:<operation>`; `command` is what follows `oxide`, minus the env and version flags. */
type Row = [id: string, needs: string[], command: string, inverse: Inverse, preconditions?: Preconditions];

const ROWS: Row[] = [
  ['bootstrap:protocol', [], 'bootstrap --tree oxide', 'bootstrap destroy --tree oxide'],
  ['bootstrap:resolver', [], 'bootstrap --tree resolver', 'bootstrap destroy --tree resolver'],
  ['bootstrap:relayer', [], 'bootstrap --tree relayer', 'bootstrap destroy --tree relayer'],
  // One seeding node per tree, each waiting on its own bootstrap and nothing else — a deployable's inputs
  // are its own, so the resolver's slots do not queue behind the protocol's account. `env:secrets` holds
  // only what every tree reads: the L1 RPC, the Etherscan key and the manifest object.
  [
    'env:secrets',
    ['bootstrap:protocol'],
    'secrets --tree oxide',
    { missing: 'nothing here deletes a secret' },
  ],
  [
    'resolver:secrets',
    ['bootstrap:resolver'],
    'secrets --tree resolver',
    { missing: 'nothing here deletes a secret' },
  ],
  [
    'relayer:secrets',
    ['bootstrap:relayer'],
    'secrets --tree relayer',
    { missing: 'nothing here deletes a secret' },
  ],
  // The protocol's, though it runs once per environment: the portal and the Pool bind these, and no other
  // unit deploys them. Its command takes no `--version`, which is what keeps it out of the per-release set.
  [
    'protocol:root-contracts',
    ['env:secrets'],
    'contracts',
    { none: 'the token, price feed, cert manager and nitro validator' },
  ],
  [
    'resolver:contracts',
    ['protocol:root-contracts', 'resolver:secrets'],
    'resolver contracts',
    {
      none: 'on chain',
    },
  ],
  ['resolver:apply', ['resolver:contracts'], 'resolver apply', 'resolver destroy', resolverApply],
  // No protocol edge and no version: the contract takes no constructor args and every version-specific address
  // travels per call. It needs the env's Aztec node, which `resolver contracts` persists.
  [
    'resolver:sipa-broadcaster',
    ['resolver:contracts'],
    'resolver apply --only sipa-broadcaster',
    // Nothing removes it and nothing should: the record, the parameter and the contract stay true together,
    // and one broadcaster serves every release on the rollup. A rollup swap re-runs it on its inputs hash.
    { none: "the environment's own root contract, one per rollup" },
    sipaBroadcaster,
  ],
  // The Pool binds the AccountRegistry immutably, so the resolver's contracts precede the protocol's.
  [
    'protocol:portal-contracts',
    ['protocol:root-contracts', 'resolver:contracts'],
    'version deploy --only portal-contracts',
    TEARDOWN,
    l1Preconditions,
  ],
  [
    'protocol:l2-contracts',
    ['protocol:portal-contracts'],
    'version deploy --only l2-contracts',
    TEARDOWN,
    l2Preconditions,
  ],
  [
    'protocol:enclave-fleet',
    ['protocol:l2-contracts'],
    'version deploy --only enclave-fleet',
    TEARDOWN,
    fleetPreconditions,
  ],
  [
    'protocol:fleet-launch',
    ['protocol:enclave-fleet'],
    'version deploy --only fleet-launch',
    TEARDOWN,
    registerPreconditions,
  ],
  [
    'protocol:fund-subsidies',
    ['protocol:portal-contracts'],
    'version deploy --only fund-subsidies',
    { none: 'a mint cannot be unminted, and the managers it mints to are contracts portal-contracts deployed.' },
    fundSubsidiesPreconditions,
  ],
  ['protocol:smoke', ['protocol:fleet-launch'], 'version deploy --only smoke', { none: 'it deploys nothing' }],
  [
    'protocol:publish-version',
    ['protocol:smoke'],
    'version deploy --only publish-version',
    {
      missing: 'teardown touches no manifest, so a torn-down version stays advertised',
    },
    publishPreconditions,
  ],
  [
    'relayer:seed',
    ['bootstrap:relayer'],
    // No `0x…`: it generates the signer, so the walk no longer stops here — and everything downstream of
    // this node, through the FPC funding and the cutover, is reachable in one pass.
    'relayer seed',
    { none: 'the key is a seed input that survives teardown on purpose, so a redeploy reuses the same signer.' },
  ],
  // The relayer pages the broadcaster's logs for deposits and L1 operations, so it waits on the resolver for
  // its feed rather than on the protocol.
  // `prover-node-url` is the relayer's own input and this step is what reads it.
  [
    'relayer:apply',
    ['relayer:seed', 'relayer:secrets', 'protocol:fleet-launch', 'resolver:sipa-broadcaster'],
    'relayer apply',
    TEARDOWN,
  ],
  [
    'env:fund-fpc',
    ['relayer:apply', 'protocol:fund-subsidies'],
    'env fund-fpc',
    { none: 'a mint, a swap and an L2 claim' },
  ],
  [
    'resolver:cutover',
    ['protocol:publish-version', 'resolver:apply', 'resolver:sipa-broadcaster'],
    'resolver cutover',
    { none: 'the record always points somewhere' },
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
  /** What undoes it, or why nothing does. Every node states one; {@link DESTROY_SEQUENCE} runs the commands. */
  inverse: Inverse;
  preconditions?: Preconditions;
  /** The command an operator runs, with this environment and version already in it. */
  commandFor(env: Env, version?: string): string;
}

/** Flags go after the verb and its subcommand, before whatever the row already carries. */
function render(command: string, id: string, env: Env, version?: string): string {
  const words = command.split(' ');
  const verb = words.filter((w, i) => !w.startsWith('--') && (i === 0 || !words[i - 1].startsWith('--')));
  const flags = words.slice(verb.length);
  const scoped = PER_VERSION.test(command) ? [`--env ${env}`, `--version ${version ?? '<v>'}`] : [`--env ${env}`];
  return ['oxide', ...verb, ...scoped, ...flags].join(' ');
}

export const ENV_GRAPH: readonly GraphNode[] = ROWS.map(([id, needs, command, inverse, preconditions]) => ({
  id,
  unit: id.split(':')[0],
  needs,
  perVersion: PER_VERSION.test(command),
  // The ellipsis in a row's command is the mark of an operator-supplied secret, so it is also the test.
  manual: command.includes('…'),
  inverse,
  preconditions,
  commandFor: (env: Env, version?: string) => render(command, id, env, version),
}));

/** Every distinct inverse command the graph declares, with the nodes that name it. */
export function declaredInverses(graph: readonly GraphNode[] = ENV_GRAPH): Map<string, string[]> {
  const byCommand = new Map<string, string[]>();
  for (const node of graph) {
    if (typeof node.inverse === 'string') {
      byCommand.set(node.inverse, [...(byCommand.get(node.inverse) ?? []), node.id]);
    }
  }
  return byCommand;
}

/**
 * The order a teardown runs those commands in, and what each one takes with it. Order is a safety judgement
 * rather than a graph property — the protocol tree holds the VPC the others attach to, so it goes last — but
 * the *set* is not: a test asserts this covers exactly what the rows declare, so a node whose inverse nothing
 * runs fails the build instead of surfacing at the next teardown.
 */
const DESTROY_ORDER: readonly (readonly [command: string, what: string])[] = [
  [TEARDOWN, 'the version: its fleet, its relayer host, its parameters'],
  ['resolver destroy', 'the resolver services host and gateway'],
  ['bootstrap destroy --tree relayer', 'the relayer tree'],
  ['bootstrap destroy --tree resolver', 'the resolver tree'],
  ['bootstrap destroy --tree oxide', 'the protocol tree'],
];

export interface DestroyStep {
  what: string;
  command: string;
  /** Derived from the command: only the version teardown takes a `--version`. */
  perVersion: boolean;
}

export const DESTROY_SEQUENCE: readonly DestroyStep[] = DESTROY_ORDER.map(([command, what]) => ({
  what,
  command,
  perVersion: command.startsWith('version '),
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
