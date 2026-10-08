import { type BridgeReceipt, readBridge } from '../bridge/bridge_receipt.js';
import { parseJson, record, requireValue, stringField } from '../lib/commands.js';
import {
  type CatalogRef,
  catalogPath,
  fetchCatalogBytes,
  fetchCatalogJson,
  parseCatalogRef,
} from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';
import {
  type Current,
  type Requires,
  type Store,
  type UnitRecord,
  type UnitSpec,
  dependency,
  requireAnchor,
  requireDependency,
} from '../lib/unit_record.js';
import { type HostRelease, parseHostRelease, requireHostBridge } from './host_release.js';
import { resolveTeeHostAmi } from './resolve_tee_host_ami.js';

type Json = Record<string, unknown>;

export type ServiceRelease = {
  environment: string;
  service: 'registrar' | 'router';
  image: string;
};

export function serviceVersion(release: ServiceRelease): string {
  const match = /@(sha256:[a-f0-9]{64})$/.exec(release.image);
  requireValue(match, `invalid ${release.service} image digest`);
  return match[1]!;
}

export type Selection = {
  environment: string;
  fleetId: string;
  bridge: CatalogRef;
  host: CatalogRef;
  services: { registrar: CatalogRef; router: CatalogRef };
  amiId: string | null;
  // The current revision when the rollout was prepared, or null for a first rollout.
  previous: CatalogRef | null;
  previousHost: { id: string; ref: CatalogRef; amiId: string } | null;
  changes: { first: boolean; bridge: boolean; host: boolean; services: boolean };
};

export type FleetBody = Json & {
  host: CatalogRef;
  services: { registrar: CatalogRef; router: CatalogRef };
  amiId: string;
  outputs: { platform: Json; services: Json; releases: Json };
  readiness: Json;
};
export type FleetReceipt = UnitRecord<FleetBody>;

export const amiPattern = /^ami-[a-f0-9]{8,17}$/;

// A fleet is fixed to its bridge: it depends on the bridge by identity, so any revision of the bridge serves. The
// services root and the registrar get each host release's own bridge revision, whose L2 artifact the enclave was
// built with.
export const fleetUnit: UnitSpec<FleetBody> = {
  kind: 'fleet',
  stages: ['ready'],
  anchoredBy: ['bridge'],
  fixed: () => ({}),
  // Readiness is evidence of each rollout.
  facts: ({ readiness: _readiness, ...facts }) => facts,
  parseBody: (r, { environment, requires }) => {
    requireDependency(requires, 'bridge', 'bridge', 'identity');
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
      outputs: {
        platform: record(outputs.platform, 'fleet platform outputs'),
        services: record(outputs.services, 'fleet service outputs'),
        releases: record(outputs.releases, 'fleet release outputs'),
      },
      readiness,
    };
  },
};

export function fleetId(value: unknown): string {
  return parseUnitId('fleet', value);
}

function override(name: string): unknown | undefined {
  const value = process.env[name];
  return value ? parseJson(value, name) : undefined;
}

export function selected(environment: string, id: string, current: Current<FleetBody> | undefined): Selection {
  const prior = current?.record;
  const previousServices = prior?.services;
  // An override, else what the current revision runs. A first rollout has to name every input; its bridge fixes the
  // fleet's bridge.
  const chosen = (name: string, fallback: unknown): unknown => {
    const value = override(name) ?? fallback;
    requireValue(value !== undefined, `a first rollout of ${id} needs ${name}`);
    return value;
  };
  const bridge = parseCatalogRef(
    chosen('TEE_BRIDGE_REFERENCE', prior?.requires.bridge?.ref),
    environment,
    'deployments/bridge/',
  );
  const host = parseCatalogRef(chosen('TEE_HOST_REFERENCE', prior?.host), environment, 'deployments/host/');
  const registrar = parseCatalogRef(
    chosen('TEE_REGISTRAR_REFERENCE', previousServices?.registrar),
    environment,
    'deployments/service/registrar/',
  );
  const router = parseCatalogRef(
    chosen('TEE_ROUTER_REFERENCE', previousServices?.router),
    environment,
    'deployments/service/router/',
  );
  const differs = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);
  const hostChanged = differs(host, prior?.host);
  const amiId = prior && !hostChanged ? prior.amiId : null;
  const previousHost =
    prior && hostChanged
      ? {
          id: stringField(prior.outputs.releases.host_id, 'previous host ID', /^enc-[a-z0-9-]{1,27}$/),
          ref: prior.host,
          amiId: prior.amiId,
        }
      : null;
  return {
    environment,
    fleetId: id,
    bridge,
    host,
    services: { registrar, router },
    amiId,
    previous: current?.ref ?? null,
    previousHost,
    changes: {
      first: !prior,
      bridge: differs(bridge, prior?.requires.bridge?.ref),
      host: hostChanged,
      services: differs(registrar, previousServices?.registrar) || differs(router, previousServices?.router),
    },
  };
}

export function validateSelection(
  store: Store,
  bucket: string,
  selection: Selection,
  current?: Current<FleetBody>,
): {
  bridge: BridgeReceipt;
  host: HostRelease;
  previousHost: HostRelease | null;
  services: Record<'registrar' | 'router', ServiceRelease>;
  requires: Requires;
} {
  const { environment, bridge: bridgeRef, host: hostRef } = selection;
  // Any bridge serves a first rollout. Afterwards the fleet's anchor keeps it on that bridge, checked before the
  // hosts so that a move is refused as such, and before anything is applied.
  const bridge = readBridge(store, bridgeRef);
  const requires = { bridge: dependency('identity', bridgeRef, bridge) };
  requireAnchor(fleetUnit, current, {} as FleetBody, requires);
  fetchCatalogBytes(bucket, bridge.l2Artifact);
  const host = parseHostRelease(fetchCatalogJson(bucket, hostRef), environment);
  requireValue(
    hostRef.path === catalogPath(environment, `deployments/host/${host.hostReleaseId}/${hostRef.sha256}.json`),
    'invalid host release path',
  );
  // Both hosts were built for this bridge; each keeps the bridge revision it was built with.
  requireHostBridge(host, bridge, bridgeRef);
  let previousHost: HostRelease | null = null;
  if (selection.previousHost) {
    previousHost = parseHostRelease(fetchCatalogJson(bucket, selection.previousHost.ref), environment);
    requireValue(
      previousHost.hostReleaseId === selection.previousHost.id,
      'previous host identity differs from verified fleet',
    );
    requireHostBridge(previousHost, bridge, bridgeRef);
  }
  const services = {} as Record<'registrar' | 'router', ServiceRelease>;
  for (const name of ['registrar', 'router'] as const) {
    const ref = selection.services[name];
    const image = record(fetchCatalogJson(bucket, ref), `${name} image record`);
    const digestImage = stringField(image.image, `${name} image`, /@sha256:[a-f0-9]{64}$/);
    requireValue(
      ref.path === catalogPath(environment, `deployments/service/${name}/${ref.sha256}.json`) &&
        image.environment === environment &&
        image.service === name,
      `invalid ${name} image record`,
    );
    services[name] = { environment, service: name, image: digestImage };
  }
  return { bridge, host, previousHost, services, requires };
}

export function resolveAmi(selection: Selection): string {
  return selection.amiId ?? stringField(resolveTeeHostAmi([]), 'resolved AMI', /^ami-[a-f0-9]{8,17}$/);
}
