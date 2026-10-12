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
  // Null for a fleet whose host releases are imported from the public registry instead of depending on a bridge
  // built here.
  bridge: CatalogRef | null;
  host: CatalogRef;
  services: { registrar: CatalogRef; router: CatalogRef };
  amiId: string | null;
  // The current revision when the rollout was prepared, or null for a first rollout.
  previous: CatalogRef | null;
  previousHost: { id: string; ref: CatalogRef; amiId: string } | null;
  changes: { first: boolean; bridge: boolean; host: boolean; services: boolean };
};

// The Portal a fleet of imported releases serves, which is fixed for the life of its ID.
export type FleetPortal = { l1ChainId: number; address: string };

export type FleetBody = Json & {
  portal?: FleetPortal;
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
// built with. A fleet of imported releases has no bridge here and is fixed to its Portal instead.
export const fleetUnit: UnitSpec<FleetBody> = {
  kind: 'fleet',
  stages: ['ready'],
  anchoredBy: requires => (requires.bridge ? ['bridge'] : []),
  fixed: body => (body.portal ? { portal: body.portal } : {}),
  // Readiness is evidence of each rollout.
  facts: ({ readiness: _readiness, ...facts }) => facts,
  parseBody: (r, { environment, requires }) => {
    let portal: FleetPortal | undefined;
    if (r.portal === undefined) {
      requireDependency(requires, 'bridge', 'bridge', 'identity');
    } else {
      requireValue(Object.keys(requires).length === 0, 'a fleet serves either a bridge or a Portal');
      portal = parsePortal(r.portal);
    }
    const services = record(r.services, 'fleet services');
    const outputs = record(r.outputs, 'fleet outputs');
    const readiness = record(r.readiness, 'fleet readiness');
    requireValue(readiness.ready === true, 'fleet readiness has not passed');
    return {
      ...r,
      ...(portal ? { portal } : {}),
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

function parsePortal(value: unknown): FleetPortal {
  const portal = record(value, 'fleet Portal');
  requireValue(Number.isSafeInteger(portal.l1ChainId) && (portal.l1ChainId as number) > 0, 'invalid fleet L1 chain');
  return {
    l1ChainId: portal.l1ChainId as number,
    address: stringField(portal.address, 'fleet Portal', /^0x[a-f0-9]{40}$/),
  };
}

// The Portal an imported host release was built for.
export function releasePortal(host: HostRelease): FleetPortal {
  return {
    l1ChainId: Number(host.bridgeContext.L1_CHAIN_ID),
    address: host.bridgeContext.PORTAL_ADDRESS.toLowerCase(),
  };
}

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
  // An override, else what the current revision runs. A first rollout has to name every input; its bridge, or the
  // Portal of its imported release, fixes the fleet's.
  const chosen = (name: string, fallback: unknown): unknown => {
    const value = override(name) ?? fallback;
    requireValue(value !== undefined, `a first rollout of ${id} needs ${name}`);
    return value;
  };
  const bridgeValue = override('TEE_BRIDGE_REFERENCE') ?? prior?.requires.bridge?.ref;
  const bridge = bridgeValue === undefined ? null : parseCatalogRef(bridgeValue, environment, 'deployments/bridge/');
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
      bridge: differs(bridge, prior?.requires.bridge?.ref ?? null),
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
  bridge: BridgeReceipt | null;
  portal: FleetPortal | null;
  host: HostRelease;
  previousHost: HostRelease | null;
  services: Record<'registrar' | 'router', ServiceRelease>;
  requires: Requires;
} {
  const { environment, bridge: bridgeRef, host: hostRef } = selection;
  // Any bridge serves a first rollout. Afterwards the fleet's anchor keeps it on that bridge, checked before the
  // hosts so that a move is refused as such, and before anything is applied.
  const bridge = bridgeRef ? readBridge(store, bridgeRef) : null;
  const requires: Requires = bridge && bridgeRef ? { bridge: dependency('identity', bridgeRef, bridge) } : {};
  if (bridge) requireAnchor(fleetUnit, current, {} as FleetBody, requires);
  const host = parseHostRelease(fetchCatalogJson(bucket, hostRef), environment);
  requireValue(
    hostRef.path === catalogPath(environment, `deployments/host/${host.hostReleaseId}/${hostRef.sha256}.json`),
    'invalid host release path',
  );
  // An imported release names its Portal, which then fixes the fleet's anchor as a bridge would.
  const portal = bridge ? null : releasePortal(host);
  if (portal) requireAnchor(fleetUnit, current, { portal } as FleetBody, requires);
  // Each host was built for this bridge and keeps the bridge revision it was built with, or was imported for
  // this Portal.
  const requireServes = (release: HostRelease) => {
    if (bridge && bridgeRef) requireHostBridge(release, bridge, bridgeRef);
    else {
      requireValue(release.publicRelease, 'host release was built for a bridge; select that bridge');
      requireValue(
        JSON.stringify(releasePortal(release)) === JSON.stringify(portal),
        'host release serves another Portal',
      );
    }
  };
  requireServes(host);
  fetchCatalogBytes(bucket, (bridge ?? host.publicRelease!).l2Artifact);
  let previousHost: HostRelease | null = null;
  if (selection.previousHost) {
    previousHost = parseHostRelease(fetchCatalogJson(bucket, selection.previousHost.ref), environment);
    requireValue(
      previousHost.hostReleaseId === selection.previousHost.id,
      'previous host identity differs from verified fleet',
    );
    requireServes(previousHost);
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
  return { bridge, portal, host, previousHost, services, requires };
}

export function resolveAmi(selection: Selection): string {
  return selection.amiId ?? stringField(resolveTeeHostAmi([]), 'resolved AMI', /^ami-[a-f0-9]{8,17}$/);
}
