import { readFileSync } from 'node:fs';
import path from 'node:path';

import { parseJson, record, requireValue, stringField } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { publishRevision, s3Store } from '../lib/unit_record.js';
import { type Selection, amiPattern, fleetId, fleetUnit, validateSelection } from './fleet_record.js';

function output(file: string): Record<string, unknown> {
  const raw = record(parseJson(readFileSync(file), file), file);
  return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, record(value, key).value]));
}

export function publishFleet(args: string[]): void {
  const [idArg, directory, bucket, ...extra] = args;
  requireValue(idArg && directory && bucket && extra.length === 0, 'usage: publish_fleet FLEET_ID OUTPUT_DIR BUCKET');
  const id = fleetId(idArg);
  const { name: environment } = deployEnvironment();
  const selection = record(
    parseJson(readFileSync(path.join(directory, 'selection.json')), 'selection'),
    'selection',
  ) as Selection;
  requireValue(
    selection.fleetId === id && selection.environment === environment,
    'selection fleet ID or environment differs from request',
  );
  const store = s3Store(bucket, environment);
  const records = validateSelection(store, bucket, selection);
  const platform = output(path.join(directory, 'platform-outputs.json'));
  const services = output(path.join(directory, 'services-outputs.json'));
  const releases = output(path.join(directory, 'releases-outputs.json'));
  const readiness = record(parseJson(readFileSync(path.join(directory, 'readiness.json')), 'readiness'), 'readiness');
  requireValue(
    readiness.ready === true && readiness.hostReleaseId === releases.host_id,
    'fleet readiness has not passed',
  );
  const running = record(readiness.runningTaskDefinitions, 'running task definitions');
  requireValue(
    running.registrar === services.registrar_task_definition_arn &&
      running.router === services.router_task_definition_arn,
    'fleet readiness does not match selected service revisions',
  );
  requireValue(
    platform.fleet_id === id && services.fleet_id === id && releases.fleet_id === id,
    'Terraform outputs disagree on fleet ID',
  );
  requireValue(
    // Terraform leaves a null output out, so a fleet of imported releases has no bridge_factory_ref at all.
    JSON.stringify(services.bridge_factory_ref ?? null) === JSON.stringify(selection.bridgeFactory) &&
      String(services.tee_registry ?? '').toLowerCase() === records.registrar.address &&
      JSON.stringify(services.host_ref) === JSON.stringify(selection.host) &&
      JSON.stringify(releases.host_ref) === JSON.stringify(selection.host) &&
      services.registrar_image === records.services.registrar.image &&
      services.router_image === records.services.router.image,
    'applied Terraform components differ from selected catalog records',
  );
  const amiId = stringField(releases.host_ami_id, 'applied host AMI', amiPattern);
  requireValue(selection.amiId === null || selection.amiId === amiId, 'applied AMI differs from selected AMI');
  // A rollout that changed nothing publishes nothing and prints the current reference.
  const { ref } = publishRevision(
    store,
    fleetUnit,
    id,
    {
      stage: 'ready',
      requires: records.requires,
      ...(records.teeRegistry ? { teeRegistry: records.teeRegistry } : {}),
      host: selection.host,
      services: selection.services,
      amiId,
      outputs: { platform, services, releases },
      readiness,
    },
    { expected: selection.previous },
  );
  console.log(JSON.stringify(ref, null, 2));
}
