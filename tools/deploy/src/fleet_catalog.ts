import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { catalogPath, fetchCatalogBytes, fetchCatalogJson, parseCatalogRef, sha256, type CatalogRef } from './catalog.js';
import { readCore, type CoreReceipt } from './core_receipt.js';
import { parseHostRelease, requireHostBridge, type HostRelease } from './host_release.js';
import { parseJson, record, requireValue, root, run, stringField } from './lib/commands.js';
import { deployEnvironment } from './lib/environment.js';
import { parseUnitId } from './lib/unit_id.js';
import { bucketPattern } from './release_schema.js';
import { dependency, publishRevision, readCurrent, requireAnchor, requireDependency, s3Store, type Current,
  type Requires, type Store, type UnitRecord, type UnitSpec } from './unit_record.js';

type Json = Record<string, unknown>;

type Selection = {
  environment: string;
  fleetId: string;
  core: CatalogRef;
  host: CatalogRef;
  services: { registrar: CatalogRef; router: CatalogRef };
  amiId: string | null;
  // The current revision when the rollout was prepared, or null for a first rollout.
  previous: CatalogRef | null;
  previousHost: { id: string; ref: CatalogRef; amiId: string } | null;
  changes: { first: boolean; core: boolean; host: boolean; services: boolean };
};

export type FleetBody = Json & {
  host: CatalogRef;
  services: { registrar: CatalogRef; router: CatalogRef };
  amiId: string;
  outputs: { platform: Json; services: Json; releases: Json };
  readiness: Json;
};
export type FleetReceipt = UnitRecord<FleetBody>;

const amiPattern = /^ami-[a-f0-9]{8,17}$/;

// A fleet is fixed to its bridge: it depends on the bridge by identity, so any revision of the bridge serves. The
// services root and the registrar get each host release's own core revision, whose L2 artifact the enclave was
// built with.
export const fleetUnit: UnitSpec<FleetBody> = {
  kind: 'fleet',
  stages: ['ready'],
  anchoredBy: ['core'],
  fixed: () => ({}),
  // Readiness is evidence of each rollout.
  facts: ({ readiness: _readiness, ...facts }) => facts,
  parseBody: (r, { environment, requires }) => {
    requireDependency(requires, 'core', 'bridge', 'identity');
    const services = record(r.services, 'fleet services');
    const outputs = record(r.outputs, 'fleet outputs');
    const readiness = record(r.readiness, 'fleet readiness');
    requireValue(readiness.ready === true, 'fleet readiness has not passed');
    return {
      ...r,
      host: parseCatalogRef(r.host, environment, 'deployments/host/'),
      services: {
        registrar: parseCatalogRef(services.registrar, environment, 'deployments/service/registrar/'),
        router: parseCatalogRef(services.router, environment, 'deployments/service/router/'),
      },
      amiId: stringField(r.amiId, 'fleet AMI', amiPattern),
      outputs: { platform: record(outputs.platform, 'fleet platform outputs'),
        services: record(outputs.services, 'fleet service outputs'),
        releases: record(outputs.releases, 'fleet release outputs') },
      readiness,
    };
  },
};

function fleetId(value: unknown): string {
  return parseUnitId('fleet', value);
}

function override(name: string): unknown | undefined {
  const value = process.env[name];
  return value ? parseJson(value, name) : undefined;
}

function selected(environment: string, id: string, current: Current<FleetBody> | undefined): Selection {
  const prior = current?.record;
  const previousServices = prior?.services;
  // An override, else what the current revision runs. A first rollout has to name every input; its core fixes the
  // fleet's bridge.
  const chosen = (name: string, fallback: unknown): unknown => {
    const value = override(name) ?? fallback;
    requireValue(value !== undefined, `a first rollout of ${id} needs ${name}`);
    return value;
  };
  const core = parseCatalogRef(chosen('TEE_CORE_REFERENCE', prior?.requires.core?.ref), environment,
    'deployments/bridge/');
  const host = parseCatalogRef(chosen('TEE_HOST_REFERENCE', prior?.host), environment, 'deployments/host/');
  const registrar = parseCatalogRef(chosen('TEE_REGISTRAR_REFERENCE', previousServices?.registrar),
    environment, 'deployments/service/registrar/');
  const router = parseCatalogRef(chosen('TEE_ROUTER_REFERENCE', previousServices?.router),
    environment, 'deployments/service/router/');
  const differs = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);
  const hostChanged = differs(host, prior?.host);
  const amiId = prior && !hostChanged ? prior.amiId : null;
  const previousHost = prior && hostChanged ? {
    id: stringField(prior.outputs.releases.host_id, 'previous host ID', /^enc-[a-z0-9-]{1,27}$/),
    ref: prior.host, amiId: prior.amiId,
  } : null;
  return { environment, fleetId: id, core, host,
    services: { registrar, router }, amiId, previous: current?.ref ?? null, previousHost,
    changes: { first: !prior, core: differs(core, prior?.requires.core?.ref), host: hostChanged,
      services: differs(registrar, previousServices?.registrar) || differs(router, previousServices?.router) } };
}

function validateSelection(store: Store, bucket: string, selection: Selection,
  current?: Current<FleetBody>): {
  core: CoreReceipt; host: HostRelease; previousHost: HostRelease | null;
  services: Record<'registrar' | 'router', Record<string, unknown>>; requires: Requires;
} {
  const { environment, core: coreRef, host: hostRef } = selection;
  // Any bridge serves a first rollout. Afterwards the fleet's anchor keeps it on that bridge, checked before the
  // hosts so that a move is refused as such, and before anything is applied.
  const core = readCore(store, coreRef);
  const requires = { core: dependency('identity', coreRef, core) };
  requireAnchor(fleetUnit, current, {} as FleetBody, requires);
  fetchCatalogBytes(bucket, core.l2Artifact);
  const host = parseHostRelease(fetchCatalogJson(bucket, hostRef), environment);
  requireValue(hostRef.path === catalogPath(environment,
    `deployments/host/${host.hostReleaseId}/${hostRef.sha256}.json`), 'invalid host release path');
  // Both hosts were built for this bridge; each keeps the core revision it was built with.
  requireHostBridge(host, core, coreRef);
  let previousHost: HostRelease | null = null;
  if (selection.previousHost) {
    previousHost = parseHostRelease(fetchCatalogJson(bucket, selection.previousHost.ref), environment);
    requireValue(previousHost.hostReleaseId === selection.previousHost.id,
      'previous host identity differs from verified fleet');
    requireHostBridge(previousHost, core, coreRef);
  }
  const services = {} as Record<'registrar' | 'router', Record<string, unknown>>;
  for (const name of ['registrar', 'router'] as const) {
    const ref = selection.services[name];
    const image = record(fetchCatalogJson(bucket, ref), `${name} image record`);
    requireValue(ref.path === catalogPath(environment, `deployments/service/${name}/${ref.sha256}.json`) &&
      image.environment === environment && image.service === name &&
      /^[a-f0-9]{40}$/.test(String(image.sourceCommit)) &&
      /@sha256:[a-f0-9]{64}$/.test(String(image.image)), `invalid ${name} image record`);
    services[name] = image;
  }
  return { core, host, previousHost, services, requires };
}

function resolveAmi(selection: Selection): string {
  return selection.amiId ?? stringField(run('node', ['infra/tee/resolve_host_ami.mjs'], { cwd: root }).stdout.trim(),
    'resolved AMI', /^ami-[a-f0-9]{8,17}$/);
}

function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

export function prepareFleet(args: string[]): void {
  const [stage, idArg, output, bucket, countArg = '0', ...extra] = args;
  requireValue(stage && idArg && output && bucket && extra.length === 0 &&
    ['platform', 'services', 'releases'].includes(stage) && ['0', '1'].includes(countArg),
  'usage: prepare_fleet platform|services|releases FLEET_ID OUT_DIR BUCKET [REGISTRAR_COUNT]');
  const id = fleetId(idArg);
  const { name: environment, region, accountId, hostedZoneId, domain } = deployEnvironment();
  const store = s3Store(bucket, environment);
  const current = readCurrent(store, fleetUnit, id);
  const selection = selected(environment, id, current);
  const records = validateSelection(store, bucket, selection, current);
  // Root outputs the TEE roots consume; the workflow loads them from SSM.
  const stateBucket = () => stringField(process.env.TEE_STATE_BUCKET, 'TEE_STATE_BUCKET', bucketPattern);
  const kmsKeyArn = () => stringField(process.env.RELEASES_KMS_KEY_ARN, 'RELEASES_KMS_KEY_ARN', /^arn:aws:kms:/);
  mkdirSync(output, { recursive: true });
  if (stage === 'releases' && process.env.TEE_OUTPUTS_ONLY !== '1') selection.amiId = resolveAmi(selection);
  writeJson(path.join(output, 'selection.json'), selection);
  writeJson(path.join(output, 'changes.json'), selection.changes);
  const name = stage === 'services' ? `services-${countArg}` : stage;
  // Every TEE root takes these; the provider refuses any other account.
  const common = { fleet_id: id, environment, aws_region: region, expected_account_id: accountId };
  let vars: Record<string, unknown>;
  if (stage === 'platform') {
    vars = common;
  } else if (stage === 'services') {
    // Each host pool runs on the core revision its release was built with; the registrar reads that revision.
    const releases = [{ id: records.host.hostReleaseId, host_release: selection.host,
      core: records.host.requires.core.ref }];
    if (selection.previousHost && records.previousHost && process.env.TEE_RETAIN_PREVIOUS_HOST !== '0') {
      releases.push({ id: selection.previousHost.id,
        host_release: selection.previousHost.ref, core: records.previousHost.requires.core.ref });
    }
    vars = {
      ...common, catalog_bucket: bucket, platform_state_bucket: stateBucket(),
      public_zone_id: hostedZoneId, domain,
      alarm_topic_arn: stringField(process.env.ALERTS_TOPIC_ARN, 'ALERTS_TOPIC_ARN', /^arn:aws:sns:/),
      release_artifact_kms_key_arns: [kmsKeyArn()],
      registrar_image: records.services.registrar.image,
      router_image: records.services.router.image,
      registrar_version: records.services.registrar.sourceCommit,
      router_version: records.services.router.sourceCommit,
      registrar_desired_count: Number(countArg),
      releases,
    };
  } else {
    const hosts: Record<string, { ref: CatalogRef; ami_id: string | null }> = {
      [records.host.hostReleaseId]: { ref: selection.host, ami_id: selection.amiId },
    };
    if (selection.previousHost && process.env.TEE_RETAIN_PREVIOUS_HOST !== '0') {
      hosts[selection.previousHost.id] = {
        ref: selection.previousHost.ref, ami_id: selection.previousHost.amiId,
      };
    }
    vars = { ...common, catalog_bucket: bucket, platform_state_bucket: stateBucket(),
      artifact_kms_key_arn: kmsKeyArn(), host_id: records.host.hostReleaseId, hosts };
  }
  writeJson(path.join(output, `${name}.tfvars.json`), vars);
  writeFileSync(path.join(output, `${name}.identity`), `${id}\n${sha256(Buffer.from(JSON.stringify(selection)))}\n`);
}

function output(file: string): Record<string, unknown> {
  const raw = record(parseJson(readFileSync(file), file), file);
  return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, record(value, key).value]));
}

export function publishFleet(args: string[]): void {
  const [idArg, directory, bucket, ...extra] = args;
  requireValue(idArg && directory && bucket && extra.length === 0,
    'usage: publish_fleet FLEET_ID OUTPUT_DIR BUCKET');
  const id = fleetId(idArg);
  const { name: environment } = deployEnvironment();
  const selection = record(parseJson(readFileSync(path.join(directory, 'selection.json')), 'selection'), 'selection') as Selection;
  requireValue(selection.fleetId === id && selection.environment === environment,
    'selection fleet ID or environment differs from request');
  const store = s3Store(bucket, environment);
  const records = validateSelection(store, bucket, selection);
  const platform = output(path.join(directory, 'platform-outputs.json'));
  const services = output(path.join(directory, 'services-outputs.json'));
  const releases = output(path.join(directory, 'releases-outputs.json'));
  const readiness = record(parseJson(readFileSync(path.join(directory, 'readiness.json')), 'readiness'), 'readiness');
  requireValue(readiness.ready === true && readiness.hostReleaseId === releases.host_id,
    'fleet readiness has not passed');
  const running = record(readiness.runningTaskDefinitions, 'running task definitions');
  requireValue(running.registrar === services.registrar_task_definition_arn &&
    running.router === services.router_task_definition_arn,
  'fleet readiness does not match selected service revisions');
  requireValue(platform.fleet_id === id && services.fleet_id === id && releases.fleet_id === id,
    'Terraform outputs disagree on fleet ID');
  requireValue(JSON.stringify(services.core_ref) === JSON.stringify(records.host.requires.core.ref) &&
    JSON.stringify(services.host_ref) === JSON.stringify(selection.host) &&
    JSON.stringify(releases.host_ref) === JSON.stringify(selection.host) &&
    services.registrar_image === records.services.registrar.image &&
    services.router_image === records.services.router.image,
  'applied Terraform components differ from selected catalog records');
  const amiId = stringField(releases.host_ami_id, 'applied host AMI', amiPattern);
  requireValue(selection.amiId === null || selection.amiId === amiId, 'applied AMI differs from selected AMI');
  // A rollout that changed nothing publishes nothing and prints the current reference.
  const { ref } = publishRevision(store, fleetUnit, id, {
    stage: 'ready', requires: records.requires, host: selection.host, services: selection.services,
    amiId, outputs: { platform, services, releases }, readiness,
  }, { expected: selection.previous });
  console.log(JSON.stringify(ref, null, 2));
}
