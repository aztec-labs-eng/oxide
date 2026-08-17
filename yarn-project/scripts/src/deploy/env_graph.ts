import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import type { Env } from '@oxide/deploy-lib/state.js';

import type { Step } from './cli_args.js';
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
 * This is the descriptive half. Nothing here applies anything: `plan` walks the graph, evaluates every node's
 * preconditions and reports them together, which is the check the 2026-08-16 run discovered serially over
 * hours. Walking it to apply, and inverting it to tear down, come after the description is proven right.
 */

export type Unit = 'bootstrap' | 'protocol' | 'relayer' | 'resolver' | 'env';

export interface GraphNode {
  /** `<unit>:<operation>`, the name a `--from`/`--only` would take. */
  id: string;
  unit: Unit;
  /** Node ids that must be complete first. */
  needs: readonly string[];
  /** What an operator runs for this node. */
  command: string;
  /** `version` nodes are per release and need `--version`; `env` nodes are stood up once. */
  scope: 'env' | 'version';
  preconditions?: (opts: { env: Env; version?: string }) => Precondition[];
}

/** A protocol step, as a node. The edges below restate the order `STEPS` already encodes, so the graph can
 *  hold the cross-unit ones in the same place. */
function protocolNode(step: Step, needs: readonly string[], pre?: GraphNode['preconditions']): GraphNode {
  return {
    id: `protocol:${step}`,
    unit: 'protocol',
    needs,
    command: `oxide version deploy --env <e> --version <v> --only ${step}`,
    scope: 'version',
    preconditions: pre,
  };
}

/**
 * The environment's dependency graph. Edges are what must have happened, not what usually happens first: the
 * three bootstrap trees have no edges between them and are proven to converge in parallel.
 */
export const ENV_GRAPH: readonly GraphNode[] = [
  {
    id: 'bootstrap:protocol',
    unit: 'bootstrap',
    needs: [],
    command: 'oxide bootstrap --env <e> --tree oxide',
    scope: 'env',
  },
  {
    id: 'bootstrap:resolver',
    unit: 'bootstrap',
    needs: [],
    command: 'oxide bootstrap --env <e> --tree resolver',
    scope: 'env',
  },
  {
    id: 'bootstrap:relayer',
    unit: 'bootstrap',
    needs: [],
    command: 'oxide bootstrap --env <e> --tree relayer',
    scope: 'env',
  },
  {
    id: 'env:secrets',
    unit: 'env',
    needs: ['bootstrap:protocol', 'bootstrap:resolver', 'bootstrap:relayer'],
    command: 'oxide secrets --env <e>',
    scope: 'env',
  },
  {
    id: 'env:contracts',
    unit: 'env',
    needs: ['env:secrets'],
    command: 'oxide contracts --env <e>',
    scope: 'env',
  },
  {
    id: 'resolver:contracts',
    unit: 'resolver',
    needs: ['env:contracts'],
    command: 'oxide resolver contracts --env <e>',
    scope: 'env',
  },
  {
    id: 'resolver:apply',
    unit: 'resolver',
    needs: ['resolver:contracts'],
    command: 'oxide resolver apply --env <e>',
    scope: 'env',
    preconditions: ({ env }) => [...ensPreconditions({ env }), ...signupPreconditions({ env })],
  },

  protocolNode('01-l1', ['env:contracts'], l1Preconditions),
  protocolNode('02-l2', ['protocol:01-l1'], l2Preconditions),
  protocolNode('03-enclave-fleet', ['protocol:02-l2'], fleetPreconditions),
  protocolNode('04-register', ['protocol:03-enclave-fleet'], registerPreconditions),

  {
    id: 'relayer:seed',
    unit: 'relayer',
    needs: ['bootstrap:relayer'],
    command: 'oxide relayer seed --env <e> --version <v> --relayer-key 0x…',
    scope: 'version',
  },
  {
    id: 'relayer:apply',
    unit: 'relayer',
    // The relayer reads the version's L1 tuple, and it must be running before anything waits on it.
    needs: ['relayer:seed', 'protocol:04-register'],
    command: 'oxide relayer apply --env <e> --version <v>',
    scope: 'version',
  },

  protocolNode('05-fund-subsidies', ['protocol:01-l1'], fundSubsidiesPreconditions),
  {
    id: 'env:fund-fpc',
    unit: 'env',
    // The join §2.3 says is hidden today: permissionless in theory, our relayer in practice.
    needs: ['relayer:apply', 'protocol:05-fund-subsidies'],
    command: 'oxide env fund-fpc --env <e> --version <v>',
    scope: 'version',
  },

  protocolNode('06-smoke', ['protocol:04-register']),
  protocolNode('07-publish', ['protocol:06-smoke'], publishPreconditions),

  {
    id: 'resolver:cutover',
    unit: 'resolver',
    needs: ['protocol:07-publish', 'resolver:apply'],
    command: 'oxide resolver cutover --env <e> --version <v>',
    scope: 'version',
    preconditions: ({ env, version }) => cutoverPreconditions({ env, version }),
  },
];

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
