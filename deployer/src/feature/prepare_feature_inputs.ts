import { parseHcl } from 'etherplan';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { bridgeUnit } from '../bridge/bridge_receipt.js';
import { parseSeed } from '../bridge/parse_bridge_seed.js';
import type { bridgeInputs } from '../bridge/prepare_bridge_inputs.js';
import type { bridgeFactoryInputs } from '../bridge_factory/prepare_bridge_factory_inputs.js';
import { address, output, requireIgnoredOutput, requireValue, root, stringField } from '../lib/commands.js';
import { deployEnvironment, environmentChain } from '../lib/environment.js';
import { registryL2 } from '../lib/l2.js';
import { bucketPattern } from '../lib/release_schema.js';
import { etherplanMixer, parseUnitId } from '../lib/unit_id.js';
import { type Requires, type Store, dependency, readCurrent, s3Store } from '../lib/unit_record.js';
import { type FeaturePins, pinVariables } from './feature_pins.js';
import { featureBridgeRole, featureUnit, requireFeatureAnchor } from './feature_record.js';
import {
  type FeatureSeed,
  declaredVariables,
  parseBridgeKeys,
  parseMigrationSubsidyConfig,
  readFeatureSeedFile,
  requireFeatureProject,
  withFeatureBridges,
} from './feature_seed.js';

// The seed of a feature run. The run gives the bridge of each key that the seed file binds (FEATURE_BRIDGES, as
// KEY=BRIDGE_ID pairs). Without it, the feature keeps the bridges of its current revision. A feature that binds no
// bridge needs neither.
export function runFeatureSeed(store: Store, environment: string, featureId: string, keys: string): FeatureSeed {
  const file = readFeatureSeedFile(environment, featureId);
  const bindsNoBridge = Object.keys(file.bridges).length === 0;
  if (keys || bindsNoBridge) return withFeatureBridges(file, parseBridgeKeys(keys));
  const current = readCurrent(store, featureUnit, featureId);
  requireValue(current, `feature ${featureId} has no revision; give FEATURE_BRIDGES`);
  const bound = current.record.seed.bridges;
  const bridges: Record<string, string> = {};
  for (const [role, key] of Object.entries(file.bridges)) {
    requireValue(Object.hasOwn(bound, role), `feature ${featureId} binds no bridge as ${role}; give FEATURE_BRIDGES`);
    requireValue(!Object.hasOwn(bridges, key) || bridges[key] === bound[role], `bridge key ${key} names two bridges`);
    bridges[key] = bound[role]!;
  }
  return withFeatureBridges(file, bridges);
}

// Feature roles name selected bridge keys; the root connects their owned resources.
export function featureInputs(
  environment: string,
  id: string,
  bridges: Record<string, Awaited<ReturnType<typeof bridgeInputs>>>,
  common: ReturnType<typeof bridgeFactoryInputs>['variables'],
  operationExecutorCodeHash: string,
  pins: FeaturePins,
  store: Store,
) {
  parseUnitId('feature', id);
  const file = readFeatureSeedFile(environment, id);
  requireValue(
    ['across', 'cctp', 'swap', 'migration', 'multistep', 'sky'].includes(file.project),
    `feature ${id} has no root module`,
  );
  const directory = path.join(root, 'etherplan/modules/features', file.project);
  requireValue(existsSync(path.join(directory, 'main.ethp')), `missing feature module ${file.project}`);
  const seed = withFeatureBridges(
    file,
    Object.fromEntries(Object.entries(bridges).map(([key, bridge]) => [key, bridge.id])),
  );
  requireValue(seed.rollupVersion === common.rollupVersion, `feature ${id} serves another L2`);
  const current = readCurrent(store, featureUnit, id);
  if (current) {
    const before = current.record;
    requireValue(
      before.project === seed.project &&
        before.l1ChainId === common.chainId &&
        before.l1GenesisHash.toLowerCase() === environmentChain(environment).genesisHash.toLowerCase() &&
        before.rollup.toLowerCase() === common.rollup.toLowerCase() &&
        before.rollupVersion === seed.rollupVersion,
      `project and L2 are fixed for feature ${id}`,
    );
    requireValue(
      JSON.stringify(before.seed.bridges) === JSON.stringify(seed.bridges),
      `bridges are fixed for feature ${id}`,
    );
  }
  const configure = seed.project === 'migration' ? parseMigrationSubsidyConfig(seed.variables) : {};
  const declared = declaredVariables(directory);
  // Carry the module's declared zero pin defaults while a fork measures them. Final root preparation requires a
  // matching measured pin for every pinned contract; these defaults can never become final preparation evidence.
  const defaults: Record<string, string> = {};
  const declarations = path.join(directory, 'variables.ethp');
  for (const block of parseHcl(declarations, readFileSync(declarations, 'utf8')).blocks) {
    const value = block.body.attributes.get('default')?.value;
    if (
      block.type === 'variable' &&
      block.labels[0]?.endsWith('CodeHash') &&
      value?.kind === 'literal' &&
      value.value === `0x${'00'.repeat(32)}`
    )
      defaults[block.labels[0]] = value.value;
  }
  const unknown = Object.keys(seed.variables).filter(name => !declared.has(name) && !Object.hasOwn(configure, name));
  requireValue(unknown.length === 0, `feature module ${seed.project} declares no ${unknown.join(', ')}`);
  if (seed.variables.operationExecutorCodeHash !== undefined)
    requireValue(
      String(seed.variables.operationExecutorCodeHash).toLowerCase() === operationExecutorCodeHash.toLowerCase(),
      `feature ${id} pins another OperationExecutor code hash`,
    );
  const variables: Record<string, unknown> = {
    ...defaults,
    ...seed.variables,
    ...pinVariables(pins),
    mixer: etherplanMixer(environment, 'feature', id),
  };
  for (const name of Object.keys(configure)) delete variables[name];
  delete variables.operationExecutorCodeHash;
  for (const [role, key] of Object.entries(file.bridges)) {
    const name = `${role}Underlying`;
    if (declared.has(name)) variables[name] = bridges[key]!.variables.underlyingAddress;
  }
  if (seed.project === 'migration') {
    requireValue(Object.keys(file.bridges).join(',') === 'destination', 'migration must bind the destination bridge');
    variables.destinationBridge = file.bridges.destination;
    variables.subsidyConfig = [
      configure.targetRelayerProfit,
      configure.maxSubsidyPerOperation,
      configure.minMigratedAmount,
    ];
    variables.previousConfig = ['0', '0', '0'];
  } else if (seed.project === 'sky') {
    requireValue(
      file.bridges.sUsds && Object.keys(file.bridges).every(role => role === 'sUsds' || role === 'dai'),
      'Sky must bind sUsds and may bind dai',
    );
    variables.sUsdsBridge = file.bridges.sUsds;
    variables.daiBridge = file.bridges.dai ?? null;
    if (file.bridges.dai) {
      requireValue(
        String(seed.variables.skyDaiAddress).toLowerCase() ===
          bridges[file.bridges.dai]!.variables.underlyingAddress.toLowerCase(),
        'Sky DAI token differs from its bound bridge',
      );
      variables.daiPortal = null;
      variables.daiPortalCodeHash = null;
    }
  } else if (seed.project === 'multistep') {
    requireValue(Object.keys(file.bridges).length === 0, 'multistep binds no bridge');
    const converter = seed.variables.skyDaiUsdsAddress;
    variables.skyDaiUsds =
      converter === undefined ? null : { address: converter, codeHash: seed.variables.skyDaiUsdsCodeHash };
    delete variables.skyDaiUsdsAddress;
    delete variables.skyDaiUsdsCodeHash;
  } else requireValue(Object.keys(file.bridges).join(',') === 'dai', `${seed.project} must bind the dai bridge`);
  return {
    project: seed.project,
    variables,
    evidence: {
      id,
      seed,
      previous: current?.ref ?? null,
      pins,
      configure: seed.project === 'migration' ? { owner: common.portalOwner, ...configure } : {},
    },
  };
}

// prepare_feature_inputs FEATURE_ID OUT_DIR RELEASES_BUCKET: writes the feature's Etherplan variables
// (feature.ethpvars) and the inputs of the later steps (inputs.json). FEATURE_BRIDGES gives the bridge of each key
// that the seed binds (runFeatureSeed). The variables are the seed's own, the chain,
// the mixer, the owner (PORTAL_OWNER), and for each bound bridge the contracts of its current revision. The variables
// for migration subsidy configuration go to `configure` in inputs.json.
export function prepareFeatureInputs(args: string[]): void {
  const [idArg, directory, bucket, ...extra] = args;
  requireValue(
    idArg && directory && bucket && extra.length === 0,
    'usage: prepare_feature_inputs FEATURE_ID OUT_DIR RELEASES_BUCKET',
  );
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  requireValue(
    !output('git', ['status', '--porcelain', '--untracked-files=all']),
    'Feature deployment requires a clean, committed source tree',
  );
  const out = requireIgnoredOutput(directory, 'feature output directory');
  const { name: environment, chain } = deployEnvironment();
  const featureId = parseUnitId('feature', idArg);
  const store = s3Store(bucket, environment);
  const seed = runFeatureSeed(store, environment, featureId, process.env.FEATURE_BRIDGES ?? '');
  const projectDirectory = requireFeatureProject(seed);
  const declared = declaredVariables(projectDirectory);
  const configure = seed.project === 'migration' ? parseMigrationSubsidyConfig(seed.variables) : {};
  const l2 = registryL2(chain.registryAddress, seed.rollupVersion);
  const owner = stringField(process.env.PORTAL_OWNER, 'PORTAL_OWNER', address);
  const mixer = etherplanMixer(environment, 'feature', featureId);

  const variables: [string, string | number | boolean][] = [
    ['chainId', chain.chainId],
    ['mixer', mixer],
    ['owner', owner],
    ['rollupVersion', seed.rollupVersion],
    ['rollup', l2.rollup],
  ];
  const bridges: Record<string, { id: string; ref: unknown; portal: string }> = {};
  const requires: Requires = {};
  for (const [role, bridgeId] of Object.entries(seed.bridges)) {
    const current = readCurrent(store, bridgeUnit, bridgeId);
    requireValue(current, `bridge ${bridgeId} has no revision; deploy it before feature ${featureId}`);
    const bridge = current.record;
    requireValue(
      bridge.rollupVersion === seed.rollupVersion && bridge.rollup.toLowerCase() === l2.rollup.toLowerCase(),
      `bridge ${bridgeId} serves another L2 than feature ${featureId}`,
    );
    const underlying = parseSeed(store.fetch(bridge.seed)).underlyingAddress;
    variables.push(
      [`${role}Portal`, bridge.portal],
      [`${role}PortalCodeHash`, bridge.portalDeployment.codeHash],
      [`${role}Underlying`, underlying],
      [`${role}PlainWithdrawalExecutor`, bridge.plainWithdrawalExecutor],
      [`${role}FpcFunder`, bridge.fpcFunder],
    );
    bridges[role] = { id: bridgeId, ref: current.ref, portal: bridge.portal };
    requires[featureBridgeRole(role)] = dependency('identity', current.ref, bridge);
  }
  // A feature ID keeps its project, its L2 and its bridges for life. Check before anything deploys, so a changed seed
  // stops here and not after apply has sent transactions.
  requireFeatureAnchor(
    store,
    featureId,
    {
      project: seed.project,
      l1ChainId: chain.chainId,
      l1GenesisHash: chain.genesisHash,
      rollupVersion: seed.rollupVersion,
      rollup: l2.rollup,
    },
    requires,
  );
  // The deployer writes the project's variables to Etherplan and keeps migration subsidy settings for its own step.
  const undeclared = Object.keys(seed.variables).filter(name => !declared.has(name) && !Object.hasOwn(configure, name));
  requireValue(undeclared.length === 0, `feature project ${seed.project} declares no ${undeclared.join(', ')}`);
  const all = [...variables, ...Object.entries(seed.variables)];
  const written = all.filter(([name]) => declared.has(name));

  mkdirSync(out, { recursive: true });
  const varFile = path.join(out, 'feature.ethpvars');
  writeFileSync(varFile, `${written.map(([name, value]) => `${name} = ${JSON.stringify(value)}`).join('\n')}\n`, {
    mode: 0o600,
  });
  const inputs = {
    environment,
    featureId,
    project: seed.project,
    workspace: `${environment}__${featureId}`,
    mixer,
    rollupVersion: seed.rollupVersion,
    rollup: l2.rollup,
    varFile,
    bridges,
    configure: seed.project === 'migration' ? { owner, ...configure } : {},
  };
  writeFileSync(path.join(out, 'inputs.json'), `${JSON.stringify(inputs, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify(inputs, null, 2));
}
