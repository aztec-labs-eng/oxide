import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import type { Env } from '@oxide/deploy-lib/state.js';

import type { ChildApproval } from './child_command.js';
import { preconditions as remoteBuildPreconditions } from './remote_build.js';
import { preconditions as resolverLivenessPreconditions } from './resolver_liveness.js';
import { preconditions as fleetPreconditions } from './steps/enclave_fleet.js';
import { preconditions as ensPreconditions } from './steps/ens.js';
import { preconditions as registerPreconditions } from './steps/fleet_launch.js';
import { preconditions as fundSubsidiesPreconditions } from './steps/fund_subsidies.js';
import { preconditions as l2Preconditions } from './steps/l2_contracts.js';
import { preconditions as l1Preconditions } from './steps/portal_contracts.js';
import { preconditions as publishPreconditions } from './steps/publish_version.js';
import { preconditions as remoteStatePreconditions } from './steps/remote_state.js';
import { preconditions as cutoverPreconditions } from './steps/resolver_cutover.js';
import { preconditions as signupPreconditions } from './steps/resolver_record.js';
import { preconditions as broadcasterPreconditions } from './steps/sipa_broadcaster.js';

export type Preconditions = (opts: { env: Env; version?: string }) => Precondition[];

const resolverApply: Preconditions = ({ env }) => [
  ...resolverLivenessPreconditions({ env }),
  ...(profileFor(env).doesEns ? ensPreconditions({ env }) : []),
  ...broadcasterPreconditions({ env }),
  ...signupPreconditions({ env }),
];

const PER_VERSION =
  /^(protocol (?:seed|deploy|import|teardown)(?: |$)|relayer (?:seed|apply)(?: |$)|env (?:fund|uniswap-pool|fund-fpc|publish)(?: |$)|resolver cutover$)/;

export type Inverse = string | { none: string } | { missing: string };
export type Interaction = 'automatic' | 'interactive' | 'manual';

const TEARDOWN = 'protocol teardown --complete';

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
  [
    'pre:bootstrap',
    [],
    'world bootstrap --only pre',
    'world bootstrap destroy --only pre',
    'yes',
    remoteStatePreconditions,
  ],
  ['protocol:bootstrap', ['pre:bootstrap'], 'protocol bootstrap', 'protocol bootstrap destroy', 'yes'],
  ['resolver:bootstrap', ['pre:bootstrap'], 'resolver bootstrap', 'resolver bootstrap destroy', 'yes'],
  ['relayer:bootstrap', ['pre:bootstrap'], 'relayer bootstrap', 'relayer bootstrap destroy', 'yes'],
  [
    'post:bootstrap',
    ['protocol:bootstrap', 'resolver:bootstrap', 'relayer:bootstrap'],
    'world bootstrap --only post',
    'world bootstrap destroy --only post',
    'yes',
  ],
  [
    'build:images',
    // pre publishes the builder instance profile; the three trees create the ECR repos it pushes to.
    // Off the critical path: it runs beside the secrets/seed/funding middle and must only finish
    // before the first image consumer (resolver:apply, protocol:enclave-fleet, relayer:apply).
    ['pre:bootstrap', 'protocol:bootstrap', 'resolver:bootstrap', 'relayer:bootstrap'],
    'build --remote',
    { none: 'images are content-addressed artifacts; the tree destroys that remove their ECR repos remove them' },
    'none',
    remoteBuildPreconditions,
  ],
  [
    'world:secrets',
    ['pre:bootstrap'],
    'world secrets',
    { missing: 'nothing here deletes a secret' },
    'none',
    undefined,
    'interactive',
  ],
  [
    'protocol:secrets',
    ['protocol:bootstrap'],
    'protocol secrets',
    { missing: 'nothing here deletes a secret' },
    'none',
    undefined,
    'interactive',
  ],
  [
    'resolver:secrets',
    ['resolver:bootstrap'],
    'resolver secrets',
    { missing: 'nothing here deletes a secret' },
    'none',
    undefined,
    'interactive',
  ],
  [
    'resolver:seed',
    ['resolver:bootstrap'],
    'resolver seed --aztec-node-url … --ens-domain … --ens-registry …',
    { none: 'resolver configuration survives environment teardown and is reused deliberately' },
    'none',
    undefined,
    'manual',
  ],
  [
    'relayer:secrets',
    ['relayer:bootstrap'],
    'relayer secrets',
    { missing: 'nothing here deletes a secret' },
    'none',
    undefined,
    'interactive',
  ],
  [
    'protocol:seed',
    ['world:secrets', 'protocol:secrets', 'resolver:seed'],
    'protocol seed',
    { none: 'protocol version inputs survive teardown so a rebuild keeps the same rollup pin and bridge sizing' },
    'none',
  ],
  [
    'env:fund',
    ['protocol:seed', 'resolver:secrets', 'relayer:seed'],
    'env fund',
    { none: 'external transfers are irreversible; reruns only converge live shortfalls' },
    'yes',
    undefined,
    'manual',
  ],
  [
    'protocol:root-contracts',
    ['env:fund'],
    'protocol contracts',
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
  [
    'resolver:apply',
    // post:bootstrap is a data dependency: the gateway Terraform and the watcher stage read the
    // collector endpoint it publishes.
    ['resolver:contracts', 'post:bootstrap', 'build:images'],
    'resolver apply',
    'resolver destroy',
    'none',
    resolverApply,
  ],
  [
    'protocol:portal-contracts',
    ['protocol:root-contracts', 'resolver:contracts', 'protocol:seed'],
    'protocol deploy --only portal-contracts',
    TEARDOWN,
    'yes',
    l1Preconditions,
  ],
  [
    'protocol:l2-contracts',
    ['protocol:portal-contracts'],
    'protocol deploy --only l2-contracts',
    TEARDOWN,
    'yes',
    l2Preconditions,
  ],
  [
    'protocol:enclave-fleet',
    // post:bootstrap is a data dependency: the version Terraform reads the collector endpoint
    // and alarms-topic handles it publishes.
    ['protocol:l2-contracts', 'post:bootstrap', 'build:images'],
    'protocol deploy --only enclave-fleet',
    TEARDOWN,
    'yes',
    fleetPreconditions,
  ],
  [
    'protocol:fleet-launch',
    // env:uniswap-pool is not a data dependency: both nodes broadcast from the protocol deployer,
    // and a shared wave would race its nonce (fee-juice bridge + PCR0 approval vs the pool txs).
    ['protocol:enclave-fleet', 'env:uniswap-pool'],
    'protocol deploy --only fleet-launch',
    TEARDOWN,
    'yes',
    registerPreconditions,
  ],
  [
    'protocol:fund-subsidies',
    ['protocol:l2-contracts'],
    'protocol deploy --only fund-subsidies',
    { none: 'a mint cannot be unminted, and the managers it mints to are contracts portal-contracts deployed.' },
    'yes',
    fundSubsidiesPreconditions,
  ],
  [
    'env:uniswap-pool',
    ['protocol:fund-subsidies'],
    'env uniswap-pool',
    {
      none: 'the Uniswap pool persists; its position NFT remains owned by the deployer and is not removed automatically',
    },
    'yes',
  ],
  ['protocol:smoke', ['protocol:fleet-launch'], 'protocol deploy --only smoke', { none: 'it deploys nothing' }, 'yes'],
  [
    'env:publish-deployment',
    ['protocol:smoke', 'resolver:apply', 'relayer:seed'],
    'env publish',
    {
      missing: 'protocol teardown retires only this release current and retains immutable deployment history',
    },
    'yes',
    publishPreconditions,
  ],
  [
    'relayer:seed',
    ['relayer:bootstrap'],
    'relayer seed',
    { none: 'the key is a seed input that survives teardown on purpose, so a redeploy reuses the same signer.' },
    'none',
  ],
  [
    'relayer:apply',
    ['relayer:seed', 'relayer:secrets', 'env:publish-deployment', 'resolver:apply', 'build:images'],
    'relayer apply',
    TEARDOWN,
    'none',
  ],
  [
    'env:fund-fpc',
    ['relayer:apply', 'env:uniswap-pool'],
    'env fund-fpc --wait-minutes 0',
    { none: 'a mint, a swap and an L2 claim' },
    'none',
  ],
  [
    'resolver:cutover',
    ['env:publish-deployment', 'resolver:apply', 'env:fund-fpc'],
    'resolver cutover',
    { none: 'the record always points somewhere' },
    'none',
    cutoverPreconditions,
  ],
];

export interface GraphNode {
  id: string;
  unit: string;
  needs: readonly string[];
  perVersion: boolean;
  manual: boolean;
  interaction: Interaction;
  childApproval: ChildApproval;
  inverse: Inverse;
  preconditions?: Preconditions;
  commandFor(env: Env, version?: string): string;
}

function render(command: string, id: string, env: Env, version?: string): string {
  const rendered =
    id === 'resolver:seed' && !profileFor(env).doesEns
      ? command.replace(' --ens-domain … --ens-registry …', '')
      : command;
  const words = rendered.split(' ');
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

export function declaredInverses(graph: readonly GraphNode[] = ENV_GRAPH): Map<string, string[]> {
  const byCommand = new Map<string, string[]>();
  for (const node of graph) {
    if (typeof node.inverse === 'string') {
      byCommand.set(node.inverse, [...(byCommand.get(node.inverse) ?? []), node.id]);
    }
  }
  return byCommand;
}

export type DestroyStepKind = 'graph-inverse' | 'teardown-hygiene';

// The id is the resume handle for `env destroy --from`, so it stays stable even when the command behind it changes.
const DESTROY_ORDER: readonly (readonly [id: string, command: string, what: string, kind?: DestroyStepKind])[] = [
  [
    'protection-reconcile',
    'env reconcile-destroy',
    'recorded Terraform destroy-safety settings for every ephemeral resource',
    'teardown-hygiene',
  ],
  ['version', TEARDOWN, 'the version: its fleet, its relayer host, its parameters'],
  ['resolver-services', 'resolver destroy', 'the resolver services host and gateway'],
  [
    'key-grants',
    'env revoke-key-grants',
    'retained signing-key grants for environment workload roles',
    'teardown-hygiene',
  ],
  // Before the resolver tree: the peering connection blocks the resolver VPC's deletion.
  ['world-post', 'world bootstrap destroy --only post', 'the world post root: collector, peering, alarms topic'],
  ['relayer-tree', 'relayer bootstrap destroy', 'the relayer tree'],
  ['resolver-tree', 'resolver bootstrap destroy', 'the resolver tree'],
  ['protocol-tree', 'protocol bootstrap destroy', 'the protocol tree'],
  [
    'world-pre',
    'world bootstrap destroy --only pre',
    'the world pre root: deploy ledger, CI plan identity, builder identity',
  ],
  [
    'secret-residue',
    'env purge-secret-residue',
    'Terraform-owned Secrets Manager residue reserved after ephemeral teardown',
    'teardown-hygiene',
  ],
];

export interface DestroyStep {
  id: string;
  what: string;
  command: string;
  perVersion: boolean;
  kind: DestroyStepKind;
}

export const DESTROY_SEQUENCE: readonly DestroyStep[] = DESTROY_ORDER.map(([id, command, what, kind]) => ({
  id,
  what,
  command,
  perVersion: command === TEARDOWN,
  kind: kind ?? 'graph-inverse',
}));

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

export function wavesOf(nodes: readonly GraphNode[], graph: readonly GraphNode[] = ENV_GRAPH): GraphNode[][] {
  const wanted = new Set(nodes.map(n => n.id));
  for (const node of nodes) {
    if (!graph.some(g => g.id === node.id)) {
      throw new Error(`${node.id} is not in the graph.`);
    }
  }
  const grouped = new Map<number, GraphNode[]>();
  for (const { node, depth } of topologicalOrder(graph)) {
    if (wanted.has(node.id)) {
      grouped.set(depth, [...(grouped.get(depth) ?? []), node]);
    }
  }
  return [...grouped.entries()].sort((a, b) => a[0] - b[0]).map(([, group]) => group);
}
