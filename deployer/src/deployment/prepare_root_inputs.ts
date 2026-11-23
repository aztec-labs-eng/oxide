import { type ParsedSpec, type PreparedResource, loadArtifacts, loadProject, prepareResources } from 'etherplan';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type Hex, createPublicClient, http, keccak256 } from 'viem';

import { portalBinding } from '../bridge/portal_binding.js';
import { bridgeInputs } from '../bridge/prepare_bridge_inputs.js';
import { readCurrentBridgeFactory } from '../bridge_factory/bridge_factory_receipt.js';
import { bridgeFactoryInputs } from '../bridge_factory/prepare_bridge_factory_inputs.js';
import { channelUnit } from '../channel/channel_record.js';
import type { FeaturePins } from '../feature/feature_pins.js';
import { featureInputs } from '../feature/prepare_feature_inputs.js';
import { forwardingTableInputs } from '../forwarding_table/forwarding_table.js';
import {
  cleanCommit,
  parseJson,
  record,
  requireIgnoredOutput,
  requireValue,
  root,
  run,
  stringField,
} from '../lib/commands.js';
import { environmentName } from '../lib/environment.js';
import { l1Rpc } from '../lib/l2.js';
import { bucketPattern } from '../lib/release_schema.js';
import { sha256 } from '../lib/s3_catalog_store.js';
import { type UnitKind, etherplanMixer, parseUnitId } from '../lib/unit_id.js';
import { readCurrent, s3Store } from '../lib/unit_record.js';
import { accountsInputs } from '../names/accounts.js';
import { ethpvars, liveCodeHash, writeJson } from '../names/common.js';
import { nameCoreInputs } from '../names/name_core.js';
import { prepareOwnerCallInputs } from './owner_call_inputs.js';
import { readRootUnfinishedPlan } from './root_result.js';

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

export function rootSelection(selectionValue: unknown) {
  const selection = record(selectionValue, 'root selection');
  const allowed = [
    'environment',
    'bridgeFactory',
    'bridges',
    'channel',
    'accounts',
    'forwardingTables',
    'nameCore',
    'features',
  ];
  requireValue(
    Object.keys(selection).every(key => allowed.includes(key)),
    'root selection has unknown fields',
  );
  const environment = stringField(selection.environment, 'environment', environmentName);
  const factoryId = parseUnitId('bridgeFactory', selection.bridgeFactory);
  const bridgeIds = selectedIds(selection.bridges, 'bridge');
  const tableIds = selectedIds(selection.forwardingTables, 'forwardingTable');
  const featureIds = selectedIds(selection.features, 'feature');
  const channelId = selection.channel == null ? null : parseUnitId('channel', selection.channel);
  const accountsId = selection.accounts == null ? null : parseUnitId('accounts', selection.accounts);
  const core = selection.nameCore == null ? null : record(selection.nameCore, 'name-core selection');
  const coreId = core ? parseUnitId('nameCore', core.id) : null;
  const ids = [
    factoryId,
    ...Object.values(bridgeIds),
    ...Object.values(tableIds),
    ...Object.values(featureIds),
    channelId,
    accountsId,
    coreId,
  ].filter(id => id !== null);
  requireValue(new Set(ids).size === ids.length, 'the root selects the same unit ID twice');
  requireValue(Object.keys(bridgeIds).length > 0, 'the root needs a bridge');
  return { selection, environment, factoryId, bridgeIds, tableIds, featureIds, channelId, accountsId, core, coreId };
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
  const portals = record(bindings.bridges, 'Portal predictions');
  for (const instance of spec.modules!.instances.filter(item => item.path[0] === 'portal')) {
    const key = (instance.path[1] as { key: string }).key;
    const binding = record(portals[key], `Portal prediction ${key}`);
    const call = resources.find(item => item.id === instance.resources.call!.deployPortal)!;
    requireValue(call.kind === 'call', `missing Portal call ${key}`);
    const caps = call.args[2] as string[];
    const predicted = portalBinding(
      {
        ...common,
        portalFactory: addresses.portalFactory!,
        teeRegistry: addresses.teeRegistry!,
        frozenNotesVerifier: addresses.frozenNotesVerifier!,
        frozenDepositsVerifier: addresses.frozenDepositsVerifier!,
        unprocessedDepositVerifier: addresses.unprocessedDepositVerifier!,
      },
      {
        underlyingAddress: String(call.args[0]),
        txAmountCap: String(caps[0]),
        rate: String(caps[1]),
        globalLimit: String(caps[2]),
      },
    );
    requireValue(
      predicted.portal.toLowerCase() === String(binding.portal).toLowerCase() &&
        predicted.initcodeHash.toLowerCase() === String(binding.portalInitcodeHash).toLowerCase(),
      `Portal ${key} differs from its prediction`,
    );
    requireValue(!/^0x0{64}$/i.test(String(binding.portalCodeHash)), `Portal ${key} has no measured runtime pin`);
  }
}

// Selection contains IDs and keys. Bindings contain verified external preparation and feature pin results.
export async function rootInputs(selectionValue: unknown, bindingsValue: unknown, bucket: string) {
  const parsed = rootSelection(selectionValue);
  const { selection, environment, factoryId, bridgeIds, tableIds, featureIds, channelId, accountsId, core, coreId } =
    parsed;
  const bindings = record(bindingsValue, 'root bindings');
  const factoryBindings = record(bindings.bridgeFactory, 'bridge factory predictions');
  const teeRegistry = stringField(
    record(factoryBindings.teeRegistry, 'TEE registry prediction').address,
    'predicted TEE registry',
    /^0x[a-fA-F0-9]{40}$/,
  );
  const portals = record(bindings.bridges, 'Portal bindings');
  const featurePins = record(bindings.features ?? {}, 'feature pins');
  requireValue(
    Object.keys(portals).every(key => key in bridgeIds),
    'Portal bindings name an unselected bridge',
  );
  requireValue(
    Object.keys(featurePins).every(key => key in featureIds),
    'pins name an unselected feature',
  );
  const store = s3Store(bucket, environment);
  const factory = rootFactoryInputs(parsed, bucket);
  const common = factory.variables;
  const bridges: Record<string, Awaited<ReturnType<typeof bridgeInputs>>> = {};
  for (const [key, id] of Object.entries(bridgeIds)) {
    requireValue(Object.hasOwn(portals, key), `missing Portal bindings for ${key}`);
    bridges[key] = await bridgeInputs(environment, id, factoryId, common, portals[key], store, teeRegistry);
  }
  const artifact = record(
    parseJson(
      readFileSync(
        path.join(root, 'dist/l1_operation_executor/artifacts/OperationExecutor.sol/OperationExecutor.json'),
      ),
      'OperationExecutor artifact',
    ),
    'OperationExecutor artifact',
  );
  const deployed = record(artifact.deployedBytecode, 'OperationExecutor runtime');
  requireValue(
    Object.keys(record(deployed.immutableReferences ?? {}, 'OperationExecutor immutables')).length === 0,
    'OperationExecutor runtime has immutables',
  );
  const runtime = stringField(deployed.object, 'OperationExecutor runtime', /^0x(?:[a-fA-F0-9]{2})+$/) as Hex;
  const operationExecutorCodeHash = keccak256(runtime);
  const previousChannel = channelId ? readCurrent(store, channelUnit, channelId) : undefined;
  if (previousChannel)
    requireValue(
      previousChannel.record.rollupVersion === common.rollupVersion &&
        previousChannel.record.rollup.toLowerCase() === common.rollup.toLowerCase() &&
        previousChannel.record.executor.codeHash === operationExecutorCodeHash,
      `L2 and executor code are fixed for channel ${channelId}`,
    );
  const accounts = accountsId ? await accountsInputs(bucket, environment, accountsId) : null;
  requireValue(Object.keys(tableIds).length === 0 || accounts, 'forwarding tables need selected accounts');
  const tables = Object.fromEntries(
    Object.entries(tableIds).map(([key, id]) => [
      key,
      forwardingTableInputs(
        environment,
        id,
        accounts!.variables.accounts.main.owner,
        common.rollupVersion,
        bridges,
        store,
      ),
    ]),
  );
  let names: ReturnType<typeof nameCoreInputs> | null = null;
  if (core) {
    const tableKey = stringField(core.forwardingTable, 'name-core forwarding-table key');
    requireValue(
      accounts && channelId && tables[tableKey],
      'name-core needs selected accounts, channel and forwarding table',
    );
    names = nameCoreInputs(environment, coreId!, tableKey, accounts, tables[tableKey], bridges, store);
    bridges[names.variables.feeTokenBridge]!.variables.fpcInputToken = names.variables.feeTokenAddress;
  }
  const variables: Record<string, unknown> = {
    ...common,
    operationExecutorCodeHash,
    bridges: Object.fromEntries(Object.entries(bridges).map(([key, bridge]) => [key, bridge.variables])),
    channels: channelId ? { main: { mixer: etherplanMixer(environment, 'channel', channelId) } } : {},
    accounts: accounts?.variables.accounts ?? {},
    forwardingTables: Object.fromEntries(Object.entries(tables).map(([key, table]) => [key, table.variables])),
    forwardingRows: Object.fromEntries(
      Object.entries(tables).flatMap(([table, input]) =>
        Object.entries(input.rowPlans).map(([bridge, config]) => [
          sha256(Buffer.from(`${table}/${bridge}`)).slice(0, 12),
          { table, bridge, ...config },
        ]),
      ),
    ),
    nameCores: names ? { main: names.variables } : {},
    nameRows: names?.nameRows ?? {},
    acrossFeatures: {},
    cctpFeatures: {},
    swapFeatures: {},
    migrationFeatures: {},
    multistepFeatures: {},
    skyFeatures: {},
  };
  const features: Record<string, ReturnType<typeof featureInputs>> = {};
  for (const [key, id] of Object.entries(featureIds)) {
    const pins = record(featurePins[key] ?? {}, `pins of feature ${key}`) as FeaturePins;
    const feature = featureInputs(environment, id, bridges, common, operationExecutorCodeHash, pins, store);
    const group = variables[`${feature.project}Features`] as Record<string, unknown>;
    requireValue(
      feature.project === 'migration' || Object.keys(group).length === 0,
      `the root selects more than one ${feature.project} feature`,
    );
    group[key] = feature.variables;
    features[key] = feature;
  }
  return {
    variables,
    common,
    features,
    evidence: {
      environment,
      selection,
      externalBindings: bindings,
      bridgeFactory: { ...factory.evidence, previous: factory.previous?.ref ?? null },
      bridges: Object.fromEntries(Object.entries(bridges).map(([key, bridge]) => [key, bridge.evidence])),
      channel: channelId ? { id: channelId, previous: previousChannel?.ref ?? null } : null,
      accounts: accounts ? { selection: accounts.selection, pins: accounts.pins, calls: accounts.calls } : null,
      forwardingTables: Object.fromEntries(Object.entries(tables).map(([key, table]) => [key, table.evidence])),
      forwardingRows: variables.forwardingRows,
      nameCore: names?.evidence ?? null,
      features: Object.fromEntries(Object.entries(features).map(([key, feature]) => [key, feature.evidence])),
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
  let contents = ethpvars(prepared.variables);
  try {
    const vars = path.join(temporary, 'root.ethpvars');
    writeFileSync(vars, contents, { mode: 0o600 });
    let { spec, resources } = await rootResources(vars);
    const unfinished = await readRootUnfinishedPlan(String(prepared.evidence.environment), {
      id: prepared.common.chainId,
      genesisHash: prepared.evidence.bridgeFactory.genesisHash as Hex,
    });
    await prepareOwnerCallInputs(
      prepared.variables,
      spec,
      resources,
      createPublicClient({ transport: http(l1Rpc()) }),
      unfinished,
    );
    contents = ethpvars(prepared.variables);
    writeFileSync(vars, contents, { mode: 0o600 });
    ({ spec, resources } = await rootResources(vars));
    requireRootPredictions(
      spec,
      resources,
      record(prepared.evidence.externalBindings, 'root bindings'),
      prepared.common,
    );
    for (const [key, feature] of Object.entries(prepared.features)) {
      const instance = spec.modules?.instances.find(
        item =>
          item.path.length === 2 &&
          item.path[0] === feature.project &&
          typeof item.path[1] === 'object' &&
          item.path[1].key === key,
      );
      requireValue(instance, `missing feature module ${feature.project}[${key}]`);
      const owned = Object.entries(instance.resources.contract ?? {}).map(([name, id]) => ({
        name,
        resource: resources.find(item => item.id === id),
      }));
      const pinned = owned.filter(
        item => item.resource?.kind === 'contract' && item.resource.creationProofMode === 'pinned-runtime',
      );
      const pins = feature.evidence.pins;
      requireValue(pinned.length === Object.keys(pins).length, `feature ${key} has missing or extra runtime pins`);
      for (const { name, resource } of pinned) {
        const pin = pins[name];
        requireValue(pin && resource?.kind === 'contract', `missing runtime pin ${key}.${name}`);
        requireValue(
          resource.address.toLowerCase() === pin.address.toLowerCase() &&
            resource.salt?.toLowerCase() === pin.salt.toLowerCase() &&
            resource.initcodeHash?.toLowerCase() === pin.initcodeHash.toLowerCase() &&
            resource.expectedCodeHash?.toLowerCase() === pin.codeHash.toLowerCase(),
          `feature ${key}.${name} differs from its pin calculation`,
        );
        requireValue(
          resource.createdCode?.length === pin.created.length &&
            pin.created.every((child, index) => {
              const actual = resource.createdCode![index]!;
              return (
                actual.getter === child.getter &&
                actual.createNonce === child.createNonce &&
                actual.address.toLowerCase() === child.address.toLowerCase() &&
                actual.codeHash.toLowerCase() === child.codeHash.toLowerCase()
              );
            }),
          `feature ${key}.${name} child pins differ`,
        );
      }
    }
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
