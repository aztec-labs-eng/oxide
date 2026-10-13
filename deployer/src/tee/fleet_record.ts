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
  // Null for a fleet whose host releases are imported from the public registry instead of depending on a bridge
  // factory deployed here.
  bridgeFactory: CatalogRef | null;
  host: CatalogRef;
  services: { registrar: CatalogRef; router: CatalogRef };
  amiId: string | null;
  // The current revision when the rollout was prepared, or null for a first rollout.
  previous: CatalogRef | null;
  previousHost: { id: string; ref: CatalogRef; amiId: string } | null;
  changes: { first: boolean; bridgeFactory: boolean; host: boolean; services: boolean };
};

// The TeeRegistry a fleet of imported releases registers its enclaves on, which is fixed for the life of its ID.
export type FleetTeeRegistry = { l1ChainId: number; address: string };

// The TeeRegistry the registrar registers enclaves on, and the L2 that receives its registration messages.
export type RegistrarRegistry = FleetTeeRegistry & { deploymentBlock: string; codeHash: string; rollupVersion: string };

export type FleetBody = Json & {
  teeRegistry?: FleetTeeRegistry;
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
// the fleet has that PCR0. A fleet of imported releases has no bridge factory here and is fixed to the TeeRegistry
// of its releases instead.
export const fleetUnit: UnitSpec<FleetBody> = {
  kind: 'fleet',
  stages: ['ready'],
  anchoredBy: requires => (requires.bridgeFactory ? ['bridgeFactory'] : []),
  fixed: body => (body.teeRegistry ? { teeRegistry: body.teeRegistry } : {}),
  // Readiness is evidence of each rollout.
  facts: ({ readiness: _readiness, ...facts }) => facts,
  parseBody: (r, { environment, requires }) => {
    let teeRegistry: FleetTeeRegistry | undefined;
    if (r.teeRegistry === undefined) {
      requireValue(Object.keys(requires).length === 1, 'a fleet requires only its bridge factory');
      requireDependency(requires, 'bridgeFactory', 'bridgeFactory', 'identity');
    } else {
      requireValue(Object.keys(requires).length === 0, 'a fleet serves either a bridge factory or a TeeRegistry');
      teeRegistry = parseTeeRegistry(r.teeRegistry);
    }
    const services = record(r.services, 'fleet services');
    const outputs = record(r.outputs, 'fleet outputs');
    const readiness = record(r.readiness, 'fleet readiness');
    requireValue(readiness.ready === true, 'fleet readiness has not passed');
    return {
      ...r,
      ...(teeRegistry ? { teeRegistry } : {}),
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

function parseTeeRegistry(value: unknown): FleetTeeRegistry {
  const registry = record(value, 'fleet TeeRegistry');
  requireValue(
    Number.isSafeInteger(registry.l1ChainId) && (registry.l1ChainId as number) > 0,
    'invalid fleet L1 chain',
  );
  return {
    l1ChainId: registry.l1ChainId as number,
    address: stringField(registry.address, 'fleet TeeRegistry', /^0x[a-f0-9]{40}$/),
  };
}

// The TeeRegistry an imported host release was published for.
export function releaseRegistry(host: HostRelease): FleetTeeRegistry {
  requireValue(host.publicRelease, 'host release was not imported from the public registry');
  const { l1ChainId, address: registry } = host.publicRelease.teeRegistry;
  return { l1ChainId, address: registry.toLowerCase() };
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
  // An override, else what the current revision runs. A first rollout has to name every input; its bridge factory, or
  // the TeeRegistry of its imported release, fixes the fleet's.
  const chosen = (name: string, fallback: unknown): unknown => {
    const value = override(name) ?? fallback;
    requireValue(value !== undefined, `a first rollout of ${id} needs ${name}`);
    return value;
  };
  const factoryValue = override('TEE_BRIDGE_FACTORY_REFERENCE') ?? prior?.requires.bridgeFactory?.ref;
  const bridgeFactory =
    factoryValue === undefined ? null : parseRevisionRef(factoryValue, environment, 'bridgeFactory').ref;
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
      bridgeFactory: differs(bridgeFactory, prior?.requires.bridgeFactory?.ref ?? null),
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
  requireValue(!host.publicRelease, 'host release was imported from the public registry; select no bridge factory');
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
  bridgeFactory: BridgeFactoryRecord | null;
  teeRegistry: FleetTeeRegistry | null;
  registrar: RegistrarRegistry;
  host: HostRelease;
  previousHost: HostRelease | null;
  services: Record<'registrar' | 'router', ServiceRelease>;
  requires: Requires;
} {
  const { environment, bridgeFactory: factoryRef, host: hostRef } = selection;
  // Any bridge factory serves a first rollout. Afterwards the fleet's anchor keeps it on that factory, checked before
  // the hosts so that a move is refused as such, and before anything is applied.
  const factory = factoryRef ? readBridgeFactory(store, factoryRef) : null;
  const requires: Requires =
    factory && factoryRef ? { bridgeFactory: dependency('identity', factoryRef, factory) } : {};
  if (factory) requireAnchor(fleetUnit, current, {} as FleetBody, requires);
  const host = parseHostRelease(fetchCatalogJson(bucket, hostRef), environment);
  requireValue(
    hostRef.path === catalogPath(environment, `deployments/host/${host.hostReleaseId}/${hostRef.sha256}.json`),
    'invalid host release path',
  );
  // An imported release names its TeeRegistry, which then fixes the fleet's anchor as a bridge factory would.
  const teeRegistry = factory ? null : releaseRegistry(host);
  if (teeRegistry) requireAnchor(fleetUnit, current, { teeRegistry } as FleetBody, requires);
  // Each host runs the enclave the TeeRegistry accepts. A host update keeps that enclave and changes only the host
  // bundles; a new enclave needs a new bridge factory, and so a new fleet.
  const requireServes = (release: HostRelease) => {
    if (factory) requireFactoryHost(release, factory);
    else {
      requireValue(release.publicRelease, 'host release was built here; select the bridge factory of its PCR0');
      requireValue(
        JSON.stringify(releaseRegistry(release)) === JSON.stringify(teeRegistry),
        'host release serves another TeeRegistry',
      );
      requireValue(
        release.measurements.PCR0.toLowerCase() === host.measurements.PCR0.toLowerCase(),
        'host releases of one TeeRegistry have another PCR0',
      );
    }
  };
  requireServes(host);
  const registrar: RegistrarRegistry = factory
    ? {
        l1ChainId: factory.l1ChainId,
        address: factory.teeRegistry.toLowerCase(),
        deploymentBlock: factory.teeRegistryDeployment.blockNumber,
        codeHash: factory.teeRegistryDeployment.codeHash.toLowerCase(),
        rollupVersion: factory.rollupVersion,
      }
    : {
        ...teeRegistry!,
        deploymentBlock: host.publicRelease!.teeRegistry.deployment.blockNumber,
        codeHash: host.publicRelease!.teeRegistry.deployment.codeHash.toLowerCase(),
        rollupVersion: host.publicRelease!.teeRegistry.rollupVersion,
      };
  requireValue(address.test(registrar.address), 'invalid TeeRegistry address');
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
  return { bridgeFactory: factory, teeRegistry, registrar, host, previousHost, services, requires };
}

export function resolveAmi(selection: Selection): string {
  return selection.amiId ?? stringField(resolveTeeHostAmi([]), 'resolved AMI', /^ami-[a-f0-9]{8,17}$/);
}
