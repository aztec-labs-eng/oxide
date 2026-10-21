import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import type { Logger } from '@aztec-labs/foundation/log';

import { type BroadcastL1Operation, L1OperationConditionKind } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { addressKey } from '@oxide/watcher-lib/address-key';

import type {
  DeploymentEnvManifestPublicConfig,
  ResolvedManifestDeployment,
} from '../config/deployment_env_manifest.js';

/** What a worker needs: whether an operation that it read from its Broadcaster is its to handle. */
export interface L1OperationOwnership {
  owns(operation: Pick<BroadcastL1Operation, 'target' | 'payoutToken' | 'condition'>): boolean;
}

/** The parts of a manifest entry that the router reads. The router has one worker for each entry. */
export type RoutedDeployment = Pick<ResolvedManifestDeployment, 'label'> & {
  publicConfig: Pick<DeploymentEnvManifestPublicConfig, 'portal' | 'token' | 'broadcaster'>;
};

/**
 * Gives each L1 operation on a Broadcaster to exactly one worker. Workers of deployments that share a Broadcaster
 * read the same operations, so without this they would all store and execute each one.
 *
 * `runRelayer` is the only writer: it adds every worker before that worker starts, the pinned one first. Workers read
 * the router only through the `L1OperationOwnership` of their Portal. The worker that handles an operation is:
 * - for a withdrawal finalization (a `MessageInOutbox` condition), the worker of the Portal that the operation
 *   targets, because only that worker can complete it;
 * - for any other operation, the first worker whose token is the payout token, and else the first worker on the
 *   Broadcaster.
 *
 * A worker added later never takes an operation from a worker added before it, except that it becomes the first
 * worker for its own token when no earlier worker had that token.
 */
export class L1OperationRouter {
  /** The deployments of the workers on each Broadcaster, by `broadcaster.toString()`, in the order they were added. */
  private readonly workers = new Map<string, RoutedDeployment[]>();

  constructor(private readonly log: Logger) {}

  /** Adds the worker of a deployment before it starts. Adding a deployment that the router already has does nothing. */
  addWorker(deployment: RoutedDeployment): void {
    const key = deployment.publicConfig.broadcaster.toString();
    const workers = this.workers.get(key) ?? [];
    if (workers.some(known => known.publicConfig.portal.equals(deployment.publicConfig.portal))) {
      return;
    }

    workers.push(deployment);
    this.workers.set(key, workers);
    if (workers.length > 1) {
      this.log.info(
        `deployments ${workers.map(known => known.label).join(', ')} share broadcaster ${key}; ` +
          'each of their L1 operations goes to one worker',
      );
    }
  }

  /** Which operations the worker of `deployment` owns. */
  ownershipFor(deployment: RoutedDeployment): L1OperationOwnership {
    const { portal, broadcaster } = deployment.publicConfig;
    return {
      owns: operation => {
        const handler = this.handlerOf(broadcaster, operation);
        return handler !== undefined && handler.publicConfig.portal.equals(portal);
      },
    };
  }

  /** The worker that handles `operation` on `broadcaster`, or undefined when no worker can handle it. */
  private handlerOf(
    broadcaster: AztecAddress,
    operation: Pick<BroadcastL1Operation, 'target' | 'payoutToken' | 'condition'>,
  ): RoutedDeployment | undefined {
    const workers = this.workers.get(broadcaster.toString()) ?? [];
    if (operation.condition.kind === L1OperationConditionKind.MessageInOutbox) {
      return workers.find(({ publicConfig }) => addressKey(publicConfig.portal) === addressKey(operation.target));
    }
    return workers.find(({ publicConfig }) => publicConfig.token.equals(operation.payoutToken)) ?? workers[0];
  }
}
