import { type ParsedSpec, type PreparedResource, loadArtifacts, loadProject, prepareResources } from 'etherplan';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { portalCallTerms, predictPortal } from '../bridge/portal_binding.js';
import { bridgeInputs } from '../bridge/prepare_bridge_inputs.js';
import { readCurrentBridgeFactory } from '../bridge_factory/bridge_factory_receipt.js';
import { bridgeFactoryInputs } from '../bridge_factory/prepare_bridge_factory_inputs.js';
import {
  boundVerification,
  builtVerificationArtifacts,
  verifyDepositLimits,
  verifyVerificationState,
} from '../bridge_factory/verification.js';
import { deploymentAztecNode } from '../lib/aztec_node.js';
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
import { requireRootWorkspace, rootWorkspace } from './root_workspace.js';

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
  rootWorkspace(environment);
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
    if (rootWorkspace(environment) !== environment) requireRootWorkspace(environment, previous.workspace);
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

// The module instances that deploy a Portal: one for each bridge.
export function portalInstances(spec: ParsedSpec) {
  return spec.modules!.instances.filter(item => item.path[0] === 'portal');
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
  for (const instance of portalInstances(spec)) {
    const key = (instance.path[1] as { key: string }).key;
    const binding = record(portals[key], `Portal prediction ${key}`);
    const call = resources.find(item => item.id === instance.resources.call!.deployPortal)!;
    requireValue(call.kind === 'call', `missing Portal call ${key}`);
    const predicted = predictPortal(factory, portalCallTerms(factory.portalFactory, call.args));
    requireValue(
      predicted.portal.toLowerCase() === String(binding.portal).toLowerCase() &&
        predicted.initcodeHash.toLowerCase() === String(binding.portalInitcodeHash).toLowerCase(),
      `Portal ${key} differs from its prediction`,
    );
    requireValue(!/^0x0{64}$/i.test(String(binding.portalCodeHash)), `Portal ${key} has no measured runtime pin`);
  }
}

// Selection contains IDs and keys. Bindings contain verified external preparation: the L1 predictions, the L2 contracts
// of the bridge factory (`bridgeFactoryL2`) and the L2 token and deposit limit of each bridge.
export async function rootInputs(selectionValue: unknown, bindingsValue: unknown, bucket: string) {
  const parsed = rootSelection(selectionValue);
  const { selection, environment, factoryId, bridgeIds } = parsed;
  const workspace = rootWorkspace(environment);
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
  // The L2 contracts of the bridge factory must be the ones its seed gives, and at the checkpointed tip with each policy
  // and each tier, and with the limits of each bridge at its Portal.
  const seed = factory.document.verification;
  const built = seed ? await builtVerificationArtifacts() : undefined;
  const verification = await boundVerification(
    built,
    environment,
    factoryId,
    seed,
    bindings.bridgeFactoryL2 === undefined ? undefined : record(bindings.bridgeFactoryL2, 'bridgeFactoryL2').verification,
  );
  const node = deploymentAztecNode(stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL'));
  if (verification)
    requireValue(
      await verifyVerificationState(node, built!, verification),
      `the L2 contracts of ${factoryId} are not at the checkpointed tip with their policies and tiers`,
    );
  const bridges: Record<string, Awaited<ReturnType<typeof bridgeInputs>>> = {};
  for (const [key, id] of Object.entries(bridgeIds)) {
    requireValue(Object.hasOwn(portals, key), `missing Portal bindings for ${key}`);
    const bridge = await bridgeInputs(
      environment,
      id,
      factoryId,
      common,
      portals[key],
      store,
      teeRegistry,
      verification?.depositAuth.address,
    );
    if (verification && bridge.evidence.depositAuth !== undefined)
      requireValue(
        await verifyDepositLimits(
          node,
          built!,
          verification,
          String(record(portals[key], `Portal bindings of ${id}`).portal),
          bridge.evidence.depositLimits,
          'checkpointed',
        ),
        `the deposit limits of ${id} are not at the checkpointed tip`,
      );
    bridges[key] = bridge;
  }
  return {
    variables: {
      ...common,
      bridges: Object.fromEntries(Object.entries(bridges).map(([key, bridge]) => [key, bridge.variables])),
    },
    common,
    evidence: {
      environment,
      selection,
      workspace,
      externalBindings: bindings,
      bridgeFactory: {
        ...factory.evidence,
        workspace,
        ...(workspace === environment
          ? {}
          : { deploymentId: parseUnitId('entry', process.env.DEPLOYMENT_ID, 'DEPLOYMENT_ID') }),
        previous: factory.previous?.ref ?? null,
        ...(verification ? { verification } : {}),
      },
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
