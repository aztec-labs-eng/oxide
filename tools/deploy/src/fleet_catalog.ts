import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { catalogPath, fetchCatalogBytes, fetchCatalogJson, parseCatalogRef,
  publishCatalogJson, sha256, type CatalogRef } from './catalog.js';
import { parseHostRelease, requireHostCore } from './host_release.js';
import { parseJson, record, requireValue, root, run, stringField } from './lib/commands.js';
import { deployEnvironment } from './lib/environment.js';
import { bucketPattern } from './release_schema.js';

type Selection = {
  schemaVersion: 1;
  environment: string;
  fleetId: string;
  core: CatalogRef;
  host: CatalogRef;
  services: { registrar: CatalogRef; router: CatalogRef };
  amiId: string | null;
  previousEtag: string | null;
  previousHost: { id: string; ref: CatalogRef; core: CatalogRef; amiId: string } | null;
  changes: { first: boolean; core: boolean; host: boolean; services: boolean };
};

function fleetId(value: unknown): string {
  return stringField(value, 'fleet ID', /^flt-[a-z0-9-]{1,12}$/);
}

function readCurrent(bucket: string, environment: string, id: string):
{ record: Record<string, unknown>; etag: string } | undefined {
  const key = catalogPath(environment, `deployments/fleet/${id}/current.json`);
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'oxide-fleet-current-'));
  try {
    const file = path.join(temporary, 'current.json');
    const result = run('aws', ['s3api', 'get-object', '--bucket', bucket, '--key', key,
      '--region', deployEnvironment().region, '--output', 'json', '--no-cli-pager', file], { allowFailure: true });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      requireValue(/NoSuchKey|Not Found|404/.test(result.stderr), `cannot read fleet pointer: ${result.stderr}`);
      return undefined;
    }
    const response = record(parseJson(result.stdout, 'S3 pointer response'), 'S3 pointer response');
    const etag = stringField(response.ETag, 'pointer ETag');
    const ref = parseCatalogRef(parseJson(readFileSync(file), 'fleet pointer'), environment,
      `deployments/fleet/${id}/`);
    const deployment = record(fetchCatalogJson(bucket, ref), 'fleet deployment');
    requireValue(deployment.schemaVersion === 1 && deployment.fleetId === id &&
      deployment.environment === environment && record(deployment.readiness, 'readiness').ready === true,
      'current pointer does not name a verified fleet deployment');
    return { record: deployment, etag };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function override(name: string): unknown | undefined {
  const value = process.env[name];
  return value ? parseJson(value, name) : undefined;
}

function selected(bucket: string, environment: string, id: string): Selection {
  const current = readCurrent(bucket, environment, id);
  const prior = current?.record;
  const previousServices = prior ? record(prior.services, 'previous services') : undefined;
  const core = parseCatalogRef(override('TEE_CORE_REFERENCE') ?? prior?.core, environment, 'deployments/bridge/');
  const host = parseCatalogRef(override('TEE_HOST_REFERENCE') ?? prior?.host, environment, 'deployments/host/');
  const registrar = parseCatalogRef(override('TEE_REGISTRAR_REFERENCE') ?? previousServices?.registrar,
    environment, 'deployments/service/registrar/');
  const router = parseCatalogRef(override('TEE_ROUTER_REFERENCE') ?? previousServices?.router,
    environment, 'deployments/service/router/');
  const differs = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);
  const hostChanged = differs(host, prior?.host);
  const amiId = prior && !hostChanged ?
    stringField(prior.amiId, 'previous AMI', /^ami-[a-f0-9]{8,17}$/) : null;
  const priorReleases = prior ? record(record(prior.outputs, 'previous outputs').releases,
    'previous release outputs') : undefined;
  const previousHost = prior && hostChanged ? {
    id: stringField(priorReleases?.host_id, 'previous host ID', /^enc-[a-z0-9-]{1,27}$/),
    ref: parseCatalogRef(prior.host, environment, 'deployments/host/'),
    core: parseCatalogRef(prior.core, environment, 'deployments/bridge/'),
    amiId: stringField(prior.amiId, 'previous AMI', /^ami-[a-f0-9]{8,17}$/),
  } : null;
  return { schemaVersion: 1, environment, fleetId: id, core, host,
    services: { registrar, router }, amiId, previousEtag: current?.etag ?? null, previousHost,
    changes: { first: !prior, core: differs(core, prior?.core), host: hostChanged,
      services: differs(registrar, previousServices?.registrar) || differs(router, previousServices?.router) } };
}

function validateSelection(bucket: string, selection: Selection): {
  core: Record<string, unknown>; host: ReturnType<typeof parseHostRelease>;
  services: Record<'registrar' | 'router', Record<string, unknown>>;
} {
  const { fleetId: id, environment, core: coreRef, host: hostRef } = selection;
  const core = record(fetchCatalogJson(bucket, coreRef), 'core receipt');
  const bridgeId = `brg-${id.slice(4)}`;
  requireValue(core.schemaVersion === 3 && core.stage === 'core' &&
    core.environment === environment && core.bridgeId === bridgeId &&
    coreRef.path === catalogPath(environment, `deployments/bridge/${bridgeId}/${coreRef.sha256}.json`),
    'core receipt does not belong to fleet');
  const targetRef = parseCatalogRef(core.target, environment, `deployments/targets/${bridgeId}/`);
  requireValue(targetRef.path === catalogPath(environment,
    `deployments/targets/${bridgeId}/${targetRef.sha256}.json`) &&
    targetRef.sha256 === core.targetSha256, 'fleet core target reference is invalid');
  const target = record(fetchCatalogJson(bucket, targetRef), 'remote target');
  requireValue(target.environment === environment && `brg-${environment}-${target.id}` === bridgeId &&
    target.chainId === core.l1ChainId && target.genesisHash === core.l1GenesisHash &&
    target.rollupVersion === core.rollupVersion &&
    String(target.rollup).toLowerCase() === String(core.rollup).toLowerCase(),
  'fleet core target identity differs from receipt');
  const artifact = parseCatalogRef(core.l2Artifact, environment, 'artifacts/contracts/l2-token/');
  requireValue(artifact.path === catalogPath(environment,
    `artifacts/contracts/l2-token/${artifact.sha256}/OxideToken.json`), 'invalid L2 artifact path');
  fetchCatalogBytes(bucket, artifact);
  const host = parseHostRelease(fetchCatalogJson(bucket, hostRef), environment);
  requireValue(hostRef.path === catalogPath(environment,
    `deployments/host/${host.hostReleaseId}/${hostRef.sha256}.json`), 'invalid host release path');
  requireHostCore(host, core, coreRef);
  if (selection.previousHost) {
    const previous = parseHostRelease(fetchCatalogJson(bucket, selection.previousHost.ref), environment);
    const previousCore = record(fetchCatalogJson(bucket, selection.previousHost.core), 'previous core receipt');
    requireValue(previous.hostReleaseId === selection.previousHost.id, 'previous host identity differs from verified fleet');
    requireHostCore(previous, previousCore, selection.previousHost.core);
  }
  const services = {} as Record<'registrar' | 'router', Record<string, unknown>>;
  for (const name of ['registrar', 'router'] as const) {
    const ref = selection.services[name];
    const image = record(fetchCatalogJson(bucket, ref), `${name} image record`);
    requireValue(ref.path === catalogPath(environment, `deployments/service/${name}/${ref.sha256}.json`) &&
      image.schemaVersion === 1 && image.environment === environment && image.service === name &&
      /^[a-f0-9]{40}$/.test(String(image.sourceCommit)) &&
      /@sha256:[a-f0-9]{64}$/.test(String(image.image)), `invalid ${name} image record`);
    services[name] = image;
  }
  return { core, host, services };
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
  const selection = selected(bucket, environment, id);
  const records = validateSelection(bucket, selection);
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
    const releases = [{ id: records.host.hostReleaseId,
      asg_name: `oxide-tee-${id}-${records.host.hostReleaseId}`,
      host_release: selection.host, core: selection.core }];
    if (selection.previousHost && process.env.TEE_RETAIN_PREVIOUS_HOST !== '0') {
      releases.push({ id: selection.previousHost.id,
        asg_name: `oxide-tee-${id}-${selection.previousHost.id}`,
        host_release: selection.previousHost.ref, core: selection.previousHost.core });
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
  const { name: environment, region } = deployEnvironment();
  const selection = record(parseJson(readFileSync(path.join(directory, 'selection.json')), 'selection'), 'selection') as Selection;
  requireValue(selection.fleetId === id && selection.environment === environment,
    'selection fleet ID or environment differs from request');
  const records = validateSelection(bucket, selection);
  const current = readCurrent(bucket, environment, id);
  requireValue((current?.etag ?? null) === selection.previousEtag, 'fleet pointer changed during rollout');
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
  requireValue(JSON.stringify(services.core_ref) === JSON.stringify(selection.core) &&
    JSON.stringify(services.host_ref) === JSON.stringify(selection.host) &&
    JSON.stringify(releases.host_ref) === JSON.stringify(selection.host) &&
    services.registrar_image === records.services.registrar.image &&
    services.router_image === records.services.router.image,
  'applied Terraform components differ from selected catalog records');
  requireValue(selection.changes.first || selection.changes.core || selection.changes.host ||
    selection.changes.services, 'fleet selection has no changes to publish');
  const amiId = stringField(releases.host_ami_id, 'applied host AMI', /^ami-[a-f0-9]{8,17}$/);
  requireValue(selection.amiId === null || selection.amiId === amiId, 'applied AMI differs from selected AMI');
  const recordValue = { schemaVersion: 1, environment, fleetId: id,
    core: selection.core, host: selection.host, services: selection.services,
    amiId, outputs: { platform, services, releases }, readiness };
  const ref = publishCatalogJson(bucket, environment, `deployments/fleet/${id}`, recordValue);
  const key = catalogPath(environment, `deployments/fleet/${id}/current.json`);
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'oxide-fleet-pointer-'));
  try {
    const file = path.join(temporary, 'current.json');
    writeJson(file, ref);
    const condition = current ? ['--if-match', current.etag] : ['--if-none-match', '*'];
    run('aws', ['s3api', 'put-object', '--bucket', bucket, '--key', key, '--body', file,
      '--content-type', 'application/json', ...condition, '--region', region, '--no-cli-pager']);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  console.log(JSON.stringify(ref, null, 2));
}
