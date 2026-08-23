import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import type { Env } from '@oxide/deploy-lib/state.js';

import type { ChildApproval } from './child_command.js';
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

/** `resolver apply` owns ENS, the SIPA broadcaster and the resolver record, so it declares all three sets. */
const resolverApply: Preconditions = ({ env }) => [
  ...ensPreconditions({ env }),
  ...broadcasterPreconditions({ env }),
  ...signupPreconditions({ env }),
];

/**
 * Per release rather than per environment, so a plan with no `--version` lists these and moves on. Read from
 * the command, not the id: the unit a node belongs to no longer decides its scope now that the protocol owns
 * an env-scoped node, but a command either takes a `--version` or it does not.
 */
const PER_VERSION = /^(version |relayer |env (?:fund|uniswap-pool|fund-fpc)$|resolver cutover$)/;

/**
 * What undoes a node: the command that removes what it made, `none` where there is nothing to remove, or
 * `missing` where it leaves something behind and no command removes it. Declared per node so that adding one
 * is a decision rather than an omission — `infra/resolver/services` sat in no destroy wave until a teardown
 * found it by hand.
 */
export type Inverse = string | { none: string } | { missing: string };
export type Interaction = 'automatic' | 'interactive' | 'manual';

/** One `version teardown` undoes every protocol node and the relayer host at once, so those rows share it. */
const TEARDOWN = 'version teardown --complete';

/** `id` is `<unit>:<operation>`; `command` is what follows `oxide`, minus the env and version flags. */
type Row = [
  id: string,
  needs: string[],
  command: string,
  inverse: Inverse,
  childApproval: ChildApproval,
  preconditions?: Preconditions,
  interaction?: Interaction,
];

const ROWS: Row[] = [
  // These stay parallel deliberately. Two late cross-tree consumers rely on today's relative critical paths:
  // the flat relayer root finishes before protocol reaches observability after its TEE AMI build, and protocol
  // creates the named manifest policy before resolver reaches 30-access after its edge + data waves. Both reads
  // fail closed if that changes. Their one shared prerequisite, the state bucket, is an explicit preceding node.
  [
    'bootstrap:state',
    [],
    'bootstrap --state-only',
    { none: 'the shared state bucket is retained across every environment teardown' },
    'yes',
  ],
  ['bootstrap:protocol', ['bootstrap:state'], 'bootstrap --tree oxide', 'bootstrap destroy --tree oxide', 'yes'],
  ['bootstrap:resolver', ['bootstrap:state'], 'bootstrap --tree resolver', 'bootstrap destroy --tree resolver', 'yes'],
  ['bootstrap:relayer', ['bootstrap:state'], 'bootstrap --tree relayer', 'bootstrap destroy --tree relayer', 'yes'],
  // One seeding node per tree, each waiting on its own bootstrap and nothing else — a deployable's inputs
  // are its own, so the resolver's slots do not queue behind the protocol's account. `env:secrets` holds
  // only what every tree reads: the L1 RPC, the Etherscan key and the manifest object.
  [
    'env:secrets',
    ['bootstrap:protocol'],
    'secrets --tree oxide',
    { missing: 'nothing here deletes a secret' },
    'none',
    undefined,
    'interactive',
  ],
  [
    'resolver:secrets',
    ['bootstrap:resolver'],
    'secrets --tree resolver',
    { missing: 'nothing here deletes a secret' },
    'none',
    undefined,
    'interactive',
  ],
  [
    'resolver:seed',
    ['bootstrap:resolver'],
    // Public operator inputs, deliberately visible rather than hidden in the secrets prompt. Interaction
    // metadata makes this a manual boundary until env apply grows typed forwarding for seed values.
    'resolver seed --aztec-node-url … --ens-domain … --ens-registry …',
    { none: 'resolver configuration survives environment teardown and is reused deliberately' },
    'none',
    undefined,
    'manual',
  ],
  [
    'relayer:secrets',
    ['bootstrap:relayer'],
    'secrets --tree relayer',
    { missing: 'nothing here deletes a secret' },
    'none',
    undefined,
    'interactive',
  ],
  // The version's bridge sizing is an input to the funding inventory, so seed it before either deployer spends.
  [
    'version:seed',
    ['env:secrets', 'resolver:seed'],
    'version seed',
    { none: 'version seed inputs survive teardown so a rebuild keeps the same rollup pin and bridge sizing' },
    'none',
  ],
  [
    'env:fund',
    ['version:seed', 'resolver:secrets', 'relayer:seed'],
    'env fund',
    { none: 'external transfers are irreversible; reruns only converge live shortfalls' },
    'yes',
    undefined,
    'manual',
  ],
  // The protocol's, though it runs once per environment: the portal and the Pool bind these, and no other
  // unit deploys them. Its command takes no `--version`, which is what keeps it out of the per-release set.
  [
    'protocol:root-contracts',
    ['env:fund'],
    'contracts',
    { none: 'the token, price feed, cert manager and nitro validator' },
    'yes',
  ],
  [
    'resolver:contracts',
    ['protocol:root-contracts', 'resolver:secrets', 'resolver:seed', 'env:fund'],
    'resolver contracts',
    {
      none: 'on chain',
    },
    'none',
  ],
  ['resolver:apply', ['resolver:contracts'], 'resolver apply', 'resolver destroy', 'none', resolverApply],
  // The Pool binds the AccountRegistry immutably, so the resolver's contracts precede the protocol's.
  [
    'protocol:portal-contracts',
    ['protocol:root-contracts', 'resolver:contracts', 'version:seed'],
    'version deploy --only portal-contracts',
    TEARDOWN,
    'yes',
    l1Preconditions,
  ],
  [
    'protocol:l2-contracts',
    ['protocol:portal-contracts'],
    'version deploy --only l2-contracts',
    TEARDOWN,
    'yes',
    l2Preconditions,
  ],
  [
    'protocol:enclave-fleet',
    ['protocol:l2-contracts'],
    'version deploy --only enclave-fleet',
    TEARDOWN,
    'yes',
    fleetPreconditions,
  ],
  [
    'protocol:fleet-launch',
    ['protocol:enclave-fleet'],
    'version deploy --only fleet-launch',
    TEARDOWN,
    'yes',
    registerPreconditions,
  ],
  [
    'protocol:fund-subsidies',
    // `l2-contracts` can bridge fee juice and always initializes the portal on L1. Both it and this
    // step sign as the protocol deployer, so they must never share a wave and independently select
    // the same account nonce. This also matches `oxide version deploy`'s direct step order.
    ['protocol:l2-contracts'],
    'version deploy --only fund-subsidies',
    { none: 'a mint cannot be unminted, and the managers it mints to are contracts portal-contracts deployed.' },
    'yes',
    fundSubsidiesPreconditions,
  ],
  [
    'env:uniswap-pool',
    // This also signs as the protocol deployer. Put it after the protocol's last signing step so a parallel
    // graph walk cannot allocate the same L1 nonce twice. The command itself no-ops when this token/fee-asset
    // pair already has active liquidity, including on a normal version redeploy.
    ['protocol:fund-subsidies'],
    'env uniswap-pool',
    {
      none: 'the Uniswap pool persists; its position NFT remains owned by the deployer and is not removed automatically',
    },
    'yes',
  ],
  [
    'protocol:smoke',
    ['protocol:fleet-launch'],
    'version deploy --only smoke',
    { none: 'it deploys nothing' },
    'yes',
  ],
  [
    'protocol:publish-version',
    ['protocol:smoke'],
    'version deploy --only publish-version',
    {
      missing: 'teardown touches no manifest, so a torn-down version stays advertised',
    },
    'yes',
    publishPreconditions,
  ],
  [
    'relayer:seed',
    ['bootstrap:relayer'],
    // No `0x…`: it generates the signer, so the walk no longer stops here — and everything downstream of
    // this node, through the FPC funding and the cutover, is reachable in one pass.
    'relayer seed',
    { none: 'the key is a seed input that survives teardown on purpose, so a redeploy reuses the same signer.' },
    'none',
  ],
  // The relayer pages the broadcaster's logs for deposits and L1 operations, so it waits on the resolver for
  // its feed rather than on the protocol.
  // `prover-node-url` is the relayer's own input and this step is what reads it.
  [
    'relayer:apply',
    ['relayer:seed', 'relayer:secrets', 'protocol:fleet-launch', 'resolver:apply'],
    'relayer apply',
    TEARDOWN,
    'none',
  ],
  [
    'env:fund-fpc',
    ['relayer:apply', 'env:uniswap-pool'],
    'env fund-fpc',
    { none: 'a mint, a swap and an L2 claim' },
    'none',
  ],
  [
    'resolver:cutover',
    ['protocol:publish-version', 'resolver:apply'],
    'resolver cutover',
    { none: 'the record always points somewhere' },
    'none',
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
  /** Execution behavior is declared independently of how the command happens to be rendered. */
  interaction: Interaction;
  /** Whether the child accepts `--yes` after the coordinator has obtained approval. */
  childApproval: ChildApproval;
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

export const ENV_GRAPH: readonly GraphNode[] = ROWS.map(
  ([id, needs, command, inverse, childApproval, preconditions, declaredInteraction]) => {
    const interaction = declaredInteraction ?? 'automatic';
    return {
      id,
      unit: id.split(':')[0],
      needs,
      perVersion: PER_VERSION.test(command),
      manual: interaction === 'manual',
      interaction,
      childApproval,
      inverse,
      preconditions,
      commandFor: (env: Env, version?: string) => render(command, id, env, version),
    };
  },
);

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
 * bootstrap trees are one such set after the state node. Their states and locks are independent; the two
 * acknowledged late timing dependencies are documented beside the rows above.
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
