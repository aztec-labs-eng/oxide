import {
  type BridgeFactoryRecord,
  bridgeFactoryUnit,
  readBridgeFactory,
  readCurrentBridgeFactory,
} from '../bridge_factory/bridge_factory_receipt.js';
import { address, parseJson, record, requireValue, stringField } from '../lib/commands.js';
import { type CatalogRef, catalogPath, fetchCatalogJson, parseCatalogRef } from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';
import {
  type Current,
  type Requires,
  type Store,
  type UnitRecord,
  type UnitSpec,
  dependency,
  parseRevisionRef,
  requireAnchor,
  requireDependency,
} from '../lib/unit_record.js';
import { type HostRelease, parseHostRelease } from './host_release.js';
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
  bridgeFactory: CatalogRef;
  host: CatalogRef;
  services: { registrar: CatalogRef; router: CatalogRef };
  amiId: string | null;
  // The current revision when the rollout was prepared, or null for a first rollout.
  previous: CatalogRef | null;
  previousHost: { id: string; ref: CatalogRef; amiId: string } | null;
  changes: { first: boolean; bridgeFactory: boolean; host: boolean; services: boolean };
};

// The TeeRegistry the registrar registers enclaves on, and the L2 that receives its registration messages.
export type RegistrarRegistry = {
  l1ChainId: number;
  address: string;
  deploymentBlock: string;
  codeHash: string;
  rollupVersion: string;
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

// A fleet is fixed to its bridge factory: it depends on the factory by identity, so any revision of the factory serves.
// The registrar registers its enclaves on the factory's TeeRegistry, which accepts one PCR0, so every host release of
// the fleet has that PCR0.
export const fleetUnit: UnitSpec<FleetBody> = {
  kind: 'fleet',
  stages: ['ready'],
  anchoredBy: ['bridgeFactory'],
  fixed: () => ({}),
  // Readiness is evidence of each rollout.
  facts: ({ readiness: _readiness, ...facts }) => facts,
  parseBody: (r, { environment, requires }) => {
    requireValue(Object.keys(requires).length === 1, 'a fleet requires only its bridge factory');
    requireDependency(requires, 'bridgeFactory', 'bridgeFactory', 'identity');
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
  // An override, else what the current revision runs. A first rollout has to name every input; its bridge factory fixes
  // the fleet's.
  const chosen = (name: string, fallback: unknown): unknown => {
    const value = override(name) ?? fallback;
    requireValue(value !== undefined, `a first rollout of ${id} needs ${name}`);
    return value;
  };
  const bridgeFactory = parseRevisionRef(
    chosen('TEE_BRIDGE_FACTORY_REFERENCE', prior?.requires.bridgeFactory?.ref),
    environment,
    'bridgeFactory',
  ).ref;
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
    bridgeFactory,
    host,
    services: { registrar, router },
    amiId,
    previous: current?.ref ?? null,
    previousHost,
    changes: {
      first: !prior,
      bridgeFactory: differs(bridgeFactory, prior?.requires.bridgeFactory?.ref),
      host: hostChanged,
      services: differs(registrar, previousServices?.registrar) || differs(router, previousServices?.router),
    },
  };
}

// The current revision of a bridge factory, for a rollout that names the factory by ID.
export function currentBridgeFactoryRef(store: Store, id: string): CatalogRef {
  const current = readCurrentBridgeFactory(store, parseUnitId(bridgeFactoryUnit.kind, id));
  requireValue(current, `bridge factory ${id} has no revision`);
  return current.ref;
}

// Fails unless the enclave of `host` is the one the bridge factory's TeeRegistry accepts.
export function requireFactoryHost(host: HostRelease, factory: BridgeFactoryRecord): void {
  requireValue(
    host.measurements.PCR0.toLowerCase() === factory.pcr0.toLowerCase(),
    `host release ${host.hostReleaseId} PCR0 differs from the PCR0 of bridge factory ${factory.id}`,
  );
}

export function validateSelection(
  store: Store,
  bucket: string,
  selection: Selection,
  current?: Current<FleetBody>,
): {
  bridgeFactory: BridgeFactoryRecord;
  registrar: RegistrarRegistry;
  host: HostRelease;
  previousHost: HostRelease | null;
  services: Record<'registrar' | 'router', ServiceRelease>;
  requires: Requires;
} {
  const { environment, bridgeFactory: factoryRef, host: hostRef } = selection;
  // Any bridge factory serves a first rollout. Afterwards the fleet's anchor keeps it on that factory, checked before
  // the hosts so that a move is refused as such, and before anything is applied.
  const factory = readBridgeFactory(store, factoryRef);
  const requires: Requires = { bridgeFactory: dependency('identity', factoryRef, factory) };
  requireAnchor(fleetUnit, current, {} as FleetBody, requires);
  const host = parseHostRelease(fetchCatalogJson(bucket, hostRef), environment);
  requireValue(
    hostRef.path === catalogPath(environment, `deployments/host/${host.hostReleaseId}/${hostRef.sha256}.json`),
    'invalid host release path',
  );
  // Each host runs the enclave the TeeRegistry accepts. A host update keeps that enclave and changes only the host
  // bundles; a new enclave needs a new bridge factory, and so a new fleet.
  requireFactoryHost(host, factory);
  const registrar: RegistrarRegistry = {
    l1ChainId: factory.l1ChainId,
    address: factory.teeRegistry.toLowerCase(),
    deploymentBlock: factory.teeRegistryDeployment.blockNumber,
    codeHash: factory.teeRegistryDeployment.codeHash.toLowerCase(),
    rollupVersion: factory.rollupVersion,
  };
  requireValue(address.test(registrar.address), 'invalid TeeRegistry address');
  let previousHost: HostRelease | null = null;
  if (selection.previousHost) {
    previousHost = parseHostRelease(fetchCatalogJson(bucket, selection.previousHost.ref), environment);
    requireValue(
      previousHost.hostReleaseId === selection.previousHost.id,
      'previous host identity differs from verified fleet',
    );
    requireFactoryHost(previousHost, factory);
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
  return { bridgeFactory: factory, registrar, host, previousHost, services, requires };
}

export function resolveAmi(selection: Selection): string {
  return selection.amiId ?? stringField(resolveTeeHostAmi([]), 'resolved AMI', /^ami-[a-f0-9]{8,17}$/);
}
