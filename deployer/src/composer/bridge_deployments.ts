import { requireValue } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { parseUnitId } from '../lib/unit_id.js';
import { type Store, readCurrent, s3Store } from '../lib/unit_record.js';
import { entryUnit, isApp } from './compose_deployment.js';

// One bridge deployment to compose. The references are JSON text, so a workflow matrix passes them unchanged.
export type BridgeDeployment = {
  deploymentId: string;
  bridgeId: string;
  bridgeReference: string;
  fleetReference: string;
};

// The bridge deployments that publish the bridges of an app deployment to the environment's bridges file. Each one
// takes one bridge of the app and the fleet that the app pins. It takes no channel, so its publication writes only
// the files in bridges/ and does not change the environment's releases.json. Its ID is the bridge ID with the
// deployment prefix, so a rerun composes the same deployment.
export function bridgeDeployments(store: Store, appDeploymentId: string): BridgeDeployment[] {
  const current = readCurrent(store, entryUnit, parseUnitId('entry', appDeploymentId, 'app deployment ID'));
  requireValue(current, `${appDeploymentId} has no composed entry`);
  requireValue(isApp(current.record.entry), `${appDeploymentId} is not an app deployment`);
  const { requires } = current.record;
  requireValue(requires.fleet?.kind === 'fleet', `${appDeploymentId} pins no fleet`);
  const fleetReference = JSON.stringify(requires.fleet.ref);
  const bridges = Object.entries(requires)
    .filter(([role, upstream]) => role.startsWith('bridge:') && upstream.kind === 'bridge')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, upstream]) => ({
      deploymentId: parseUnitId('entry', `dep-${upstream.id}`, `bridge deployment ID of ${upstream.id}`),
      bridgeId: upstream.id,
      bridgeReference: JSON.stringify(upstream.ref),
      fleetReference,
    }));
  requireValue(bridges.length > 0, `${appDeploymentId} pins no bridge`);
  return bridges;
}

// bridge_deployments APP_DEPLOYMENT_ID BUCKET: prints, as one JSON line, the bridge deployments that publish the
// app deployment's bridges to the bridges file of TARGET_ENVIRONMENT.
export function bridgeDeploymentsCommand(args: string[]): void {
  const [appDeploymentId, bucket, ...extra] = args;
  requireValue(appDeploymentId && bucket && extra.length === 0, 'usage: bridge_deployments APP_DEPLOYMENT_ID BUCKET');
  console.log(JSON.stringify(bridgeDeployments(s3Store(bucket, deployEnvironment().name), appDeploymentId)));
}
