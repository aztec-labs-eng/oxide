import { type ParsedSpec, type PreparedResource, loadArtifacts, loadProject, prepareResources } from 'etherplan';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { type PortalKind, portalKindOfModule, portalKinds, verifiedPortalKind } from '../bridge/portal_binding.js';
import { bridgeInputs } from '../bridge/prepare_bridge_inputs.js';
import { readCurrentBridgeFactory } from '../bridge_factory/bridge_factory_receipt.js';
import { bridgeFactoryInputs } from '../bridge_factory/prepare_bridge_factory_inputs.js';
import {
  cleanCommit,
  ethpvars,
  liveCodeHash,
  parseJson,
  record,
  requireIgnoredOutput,
  requireValue,
  root,
  run,
  stringField,
  writeJson,
} from '../lib/commands.js';
import { environmentName } from '../lib/environment.js';
import { l1Rpc } from '../lib/l2.js';
import { bucketPattern } from '../lib/release_schema.js';
import { type UnitKind, parseUnitId } from '../lib/unit_id.js';
import { s3Store } from '../lib/unit_record.js';

function selectedIds(value: unknown, kind: UnitKind): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record(value ?? {}, `${kind} selection`))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, id]) => {
        requireValue(/^[a-z0-9]{1,12}$/.test(key), `invalid ${kind} key ${key}`);
        return [key, parseUnitId(kind, id)];
      }),
  );
}

// A root deploys one bridge factory and the bridges of its keys.
export function rootSelection(selectionValue: unknown) {
  const selection = record(selectionValue, 'root selection');
  requireValue(
    Object.keys(selection).every(key => ['environment', 'bridgeFactory', 'bridges'].includes(key)),
    'root selection has unknown fields',
  );
  const environment = stringField(selection.environment, 'environment', environmentName);
  const factoryId = parseUnitId('bridgeFactory', selection.bridgeFactory);
  const bridgeIds = selectedIds(selection.bridges, 'bridge');
  const ids = [factoryId, ...Object.values(bridgeIds)];
  requireValue(new Set(ids).size === ids.length, 'the root selects the same unit ID twice');
  requireValue(Object.keys(bridgeIds).length > 0, 'the root needs a bridge');
  return { selection, environment, factoryId, bridgeIds };
}

// External preparation and the root writer enforce the same factory identity before using its predictions.
export function rootFactoryInputs(selection: ReturnType<typeof rootSelection>, bucket: string) {
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  const { environment, factoryId } = selection;
  const store = s3Store(bucket, environment);
  const factory = bridgeFactoryInputs(factoryId, environment, bucket);
  const common = factory.variables;
  const rpc = l1Rpc();
  requireValue(
    run('cast', ['chain-id', '--rpc-url', rpc]).stdout.trim() === String(common.chainId),
    'L1 chain ID differs from the environment',
  );
  requireValue(
    run('cast', ['block', '0', '--field', 'hash', '--rpc-url', rpc]).stdout.trim().toLowerCase() ===
      factory.evidence.genesisHash.toLowerCase(),
    'L1 genesis differs from the environment',
  );
  requireValue(
    liveCodeHash(common.registryAddress, rpc).toLowerCase() === common.registryCodeHash.toLowerCase(),
    'Aztec Registry code hash differs from the environment',
  );
  const previousFactory = readCurrentBridgeFactory(store, factoryId);
  if (previousFactory) {
    const previous = previousFactory.record;
    requireValue(
      previous.seed.sha256 === factory.evidence.seedSha256 &&
        previous.pcr0Hash === common.bridgeFactory.pcr0Hash &&
        previous.owner.toLowerCase() === common.portalOwner.toLowerCase() &&
        previous.rollup.toLowerCase() === common.rollup.toLowerCase(),
      `seed, host, owner and L2 are fixed for factory ${factoryId}`,
    );
  }
  return { ...factory, previous: previousFactory };
}

// The key of the one instance of the verifiedPortalFactory module. The bridge factory has one VerifiedPortalFactory for
// all its verified bridges.
export const verifiedPortalFactoryKey = 'shared';

// The root variable that makes the VerifiedPortalFactory: one field when the root has a verified bridge, and none when
// it has none.
export function verifiedPortalFactoryRecord(verified: boolean): Record<string, Record<string, never>> {
  return verified ? { [verifiedPortalFactoryKey]: {} } : {};
}

export function verifiedPortalFactoryInstance(spec: ParsedSpec) {
  return spec.modules!.instances.find(item => item.path[0] === 'verifiedPortalFactory');
}

// The module instances that deploy a Portal: one for each bridge, of the module of its kind.
export function portalInstances(spec: ParsedSpec) {
  return spec.modules!.instances.filter(item => portalKindOfModule(item.path[0]) !== undefined);
}

export async function rootResources(varFile: string) {
  const file = path.join(root, 'etherplan/deployment/main.ethp');
  const { spec } = await loadProject(file, { workspace: 'default', varFiles: [varFile] });
  return { spec, resources: prepareResources(spec, null, await loadArtifacts(spec, file)).resources };
}

export function requireRootPredictions(
  spec: ParsedSpec,
  resources: PreparedResource[],
  bindings: Record<string, unknown>,
  common: ReturnType<typeof bridgeFactoryInputs>['variables'],
): void {
  const instance = spec.modules!.instances.find(item => item.path.length === 1 && item.path[0] === 'bridgeFactory')!;
  const predictions = record(bindings.bridgeFactory, 'bridge factory predictions');
  const owned = Object.entries(instance.resources.contract!);
  requireValue(owned.length === Object.keys(predictions).length, 'missing or extra factory predictions');
  const addresses: Record<string, string> = {};
  for (const [name, id] of owned) {
    const resource = resources.find(item => item.id === id)!;
    const expected = record(predictions[name], `factory prediction ${name}`);
    requireValue(
      resource.kind === 'contract' &&
        resource.address.toLowerCase() === String(expected.address).toLowerCase() &&
        resource.salt?.toLowerCase() === String(expected.salt).toLowerCase() &&
        resource.initcodeHash?.toLowerCase() === String(expected.initcodeHash).toLowerCase(),
      `factory ${name} differs from its prediction`,
    );
    addresses[name] = resource.address;
  }
  const factory = {
    ...common,
    portalFactory: addresses.portalFactory!,
    teeRegistry: addresses.teeRegistry!,
    frozenNotesVerifier: addresses.frozenNotesVerifier!,
    frozenDepositsVerifier: addresses.frozenDepositsVerifier!,
    unprocessedDepositVerifier: addresses.unprocessedDepositVerifier!,
  };
  const portals = record(bindings.bridges, 'Portal predictions');
  // The VerifiedPortalFactory of the bridge factory must be the one that the bindings of each verified bridge predicted.
  const shared = verifiedPortalFactoryInstance(spec);
  const verifiedPortalFactory = resources.find(item => item.id === shared?.resources.contract?.portalFactory);
  for (const instance of portalInstances(spec)) {
    const kind = portalKindOfModule(instance.path[0])!;
    const key = (instance.path[1] as { key: string }).key;
    const binding = record(portals[key], `Portal prediction ${key}`);
    const call = resources.find(item => item.id === instance.resources.call!.deployPortal)!;
    requireValue(call.kind === 'call', `missing Portal call ${key}`);
    if (kind === verifiedPortalKind) {
      const expected = record(
        record(binding.verification, `verification of ${key}`).portalFactory,
        `VerifiedPortalFactory prediction of ${key}`,
      );
      requireValue(
        verifiedPortalFactory?.kind === 'contract' &&
          verifiedPortalFactory.address.toLowerCase() === String(expected.address).toLowerCase() &&
          verifiedPortalFactory.salt?.toLowerCase() === String(expected.salt).toLowerCase() &&
          verifiedPortalFactory.initcodeHash?.toLowerCase() === String(expected.initcodeHash).toLowerCase(),
        `VerifiedPortalFactory of ${key} differs from its prediction`,
      );
    }
    const portalFactory = kind.factory({
      portalFactory: factory.portalFactory,
      verifiedPortalFactory: verifiedPortalFactory?.address,
    });
    const predicted = kind.predict(factory, kind.callTerms(portalFactory, call.args));
    requireValue(
      predicted.portal.toLowerCase() === String(binding.portal).toLowerCase() &&
        predicted.initcodeHash.toLowerCase() === String(binding.portalInitcodeHash).toLowerCase(),
      `Portal ${key} differs from its prediction`,
    );
    requireValue(!/^0x0{64}$/i.test(String(binding.portalCodeHash)), `Portal ${key} has no measured runtime pin`);
  }
}

// Selection contains IDs and keys. Bindings contain verified external preparation.
export async function rootInputs(selectionValue: unknown, bindingsValue: unknown, bucket: string) {
  const parsed = rootSelection(selectionValue);
  const { selection, environment, factoryId, bridgeIds } = parsed;
  const bindings = record(bindingsValue, 'root bindings');
  const factoryBindings = record(bindings.bridgeFactory, 'bridge factory predictions');
  const teeRegistry = stringField(
    record(factoryBindings.teeRegistry, 'TEE registry prediction').address,
    'predicted TEE registry',
    /^0x[a-fA-F0-9]{40}$/,
  );
  const portals = record(bindings.bridges, 'Portal bindings');
  requireValue(
    Object.keys(portals).every(key => key in bridgeIds),
    'Portal bindings name an unselected bridge',
  );
  const store = s3Store(bucket, environment);
  const factory = rootFactoryInputs(parsed, bucket);
  const common = factory.variables;
  const bridges: Record<string, Awaited<ReturnType<typeof bridgeInputs>>> = {};
  for (const [key, id] of Object.entries(bridgeIds)) {
    requireValue(Object.hasOwn(portals, key), `missing Portal bindings for ${key}`);
    bridges[key] = await bridgeInputs(environment, id, factoryId, common, portals[key], store, teeRegistry);
  }
  // Each kind of bridge has its own root variable, with one field for each bridge of that kind.
  const variables = (kind: PortalKind) =>
    Object.fromEntries(
      Object.entries(bridges)
        .filter(([, bridge]) => bridge.kind === kind)
        .map(([key, bridge]) => [key, bridge.variables]),
    );
  return {
    variables: {
      ...common,
      ...Object.fromEntries(portalKinds.map(kind => [kind.rootVariable, variables(kind)])),
      verifiedPortalFactory: verifiedPortalFactoryRecord(
        Object.values(bridges).some(bridge => bridge.kind === verifiedPortalKind),
      ),
    },
    common,
    evidence: {
      environment,
      selection,
      externalBindings: bindings,
      bridgeFactory: { ...factory.evidence, previous: factory.previous?.ref ?? null },
      bridges: Object.fromEntries(Object.entries(bridges).map(([key, bridge]) => [key, bridge.evidence])),
    },
  };
}

// prepare_root_inputs SELECTION_JSON BINDINGS_JSON OUTPUT_DIR RELEASES_BUCKET
export async function prepareRootInputs(args: string[]): Promise<void> {
  const [selectionFile, bindingsFile, directory, bucket, ...extra] = args;
  requireValue(
    selectionFile && bindingsFile && directory && bucket && extra.length === 0,
    'usage: prepare_root_inputs SELECTION_JSON BINDINGS_JSON OUTPUT_DIR RELEASES_BUCKET',
  );
  const sourceCommit = cleanCommit();
  const out = requireIgnoredOutput(directory, 'root input directory');
  const prepared = await rootInputs(
    parseJson(readFileSync(selectionFile), 'root selection'),
    parseJson(readFileSync(bindingsFile), 'root bindings'),
    bucket,
  );
  mkdirSync(out, { recursive: true });
  const temporary = mkdtempSync(path.join(out, '.prepare-'));
  const contents = ethpvars(prepared.variables);
  try {
    const vars = path.join(temporary, 'root.ethpvars');
    writeFileSync(vars, contents, { mode: 0o600 });
    const { spec, resources } = await rootResources(vars);
    requireRootPredictions(
      spec,
      resources,
      record(prepared.evidence.externalBindings, 'root bindings'),
      prepared.common,
    );
    writeFileSync(path.join(out, 'root.ethpvars'), contents, { mode: 0o600 });
    writeJson(path.join(out, 'inputs.json'), {
      ...prepared.evidence,
      sourceCommit,
      varFile: path.join(out, 'root.ethpvars'),
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  console.log(
    JSON.stringify({ varFile: path.join(out, 'root.ethpvars'), evidenceFile: path.join(out, 'inputs.json') }),
  );
}
