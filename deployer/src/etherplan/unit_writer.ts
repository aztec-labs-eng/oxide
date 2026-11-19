import { record, requireValue, stringField } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import type { UnitKind } from '../lib/unit_id.js';
import { s3Store, unitDirectory } from '../lib/unit_record.js';
import { requireRootOwnership } from './root_ownership.js';

const kinds: Record<string, UnitKind> = {
  'bridge-factory': 'bridgeFactory',
  bridge: 'bridge',
  portal: 'bridge',
  channel: 'channel',
  accounts: 'accounts',
  'forwarding-table': 'forwardingTable',
  'name-core': 'nameCore',
};

export function checkUnitOwnership(
  project: string,
  id: string,
  bucket: string,
  environment: string,
  workspace?: string,
): void {
  const kind = project.startsWith('features/') ? 'feature' : kinds[project];
  if (!kind) return;
  const store = s3Store(bucket, environment),
    pointer = store.pointer(unitDirectory(kind, id));
  requireRootOwnership(pointer ? record(store.fetch(pointer.ref), 'unit revision') : undefined, workspace);
}

export function requireUnitWriter(args: string[]): void {
  const [project, workspace, ...extra] = args;
  requireValue(project && workspace && extra.length === 0, 'usage: require_unit_writer PROJECT WORKSPACE');
  const { name: environment } = deployEnvironment();
  if (!workspace.startsWith(`${environment}__`)) return;
  const bucket = stringField(
    process.env.RELEASE_BUCKET ?? process.env.BRIDGE_RELEASE_BUCKET ?? process.env.BRIDGE_FACTORY_RELEASE_BUCKET,
    'RELEASE_BUCKET',
  );
  checkUnitOwnership(project, workspace.slice(environment.length + 2), bucket, environment);
}
