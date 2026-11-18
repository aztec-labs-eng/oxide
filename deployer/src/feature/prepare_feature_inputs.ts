import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { bridgeUnit } from '../bridge/bridge_receipt.js';
import { parseSeed } from '../bridge/parse_bridge_seed.js';
import { address, output, requireIgnoredOutput, requireValue, stringField } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { registryL2 } from '../lib/l2.js';
import { bucketPattern } from '../lib/release_schema.js';
import { etherplanMixer, parseUnitId } from '../lib/unit_id.js';
import { type Requires, type Store, dependency, readCurrent, s3Store } from '../lib/unit_record.js';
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

export type FeatureBridgeInputs = {
  portal: string;
  portalCodeHash: string;
  underlying: string;
  plainWithdrawalExecutor: string;
  fpcFunder: string;
};

// Actual revisions and prepared bindings use the same variable transformation.
export function featureVariables(
  seed: FeatureSeed,
  chainId: number,
  mixer: string,
  owner: string,
  rollup: string,
  bindings: Record<string, FeatureBridgeInputs>,
): Record<string, string | number | boolean> {
  const variables: Record<string, string | number | boolean> = {
    chainId,
    mixer,
    owner,
    rollupVersion: seed.rollupVersion,
    rollup,
  };
  for (const role of Object.keys(seed.bridges)) {
    const binding = bindings[role];
    requireValue(binding, `feature has no prepared binding for ${role}`);
    Object.assign(variables, {
      [`${role}Portal`]: binding.portal,
      [`${role}PortalCodeHash`]: binding.portalCodeHash,
      [`${role}Underlying`]: binding.underlying,
      [`${role}PlainWithdrawalExecutor`]: binding.plainWithdrawalExecutor,
      [`${role}FpcFunder`]: binding.fpcFunder,
    });
  }
  return { ...variables, ...seed.variables };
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

  const bindings: Record<string, FeatureBridgeInputs> = {};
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
    bindings[role] = {
      portal: bridge.portal,
      portalCodeHash: bridge.portalDeployment.codeHash,
      underlying,
      plainWithdrawalExecutor: bridge.plainWithdrawalExecutor,
      fpcFunder: bridge.fpcFunder,
    };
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
  const all = Object.entries(featureVariables(seed, chain.chainId, mixer, owner, l2.rollup, bindings));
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

// Wait only for this feature's bound bridges and for receipts from this source revision.
export async function waitFeatureBridges(args: string[]): Promise<void> {
  const [id, bucket, sourceCommit, ...extra] = args;
  requireValue(
    id && bucket && sourceCommit && extra.length === 0,
    'usage: wait_feature_bridges FEATURE_ID BUCKET SOURCE_COMMIT',
  );
  requireValue(/^[0-9a-f]{40}$/.test(sourceCommit), 'Invalid source commit');
  requireValue(bucketPattern.test(bucket), 'Invalid releases bucket');
  const { name: environment } = deployEnvironment();
  const store = s3Store(bucket, environment);
  const seed = runFeatureSeed(store, environment, parseUnitId('feature', id), process.env.FEATURE_BRIDGES ?? '');
  const pending = new Set(Object.values(seed.bridges));
  const deadline = Date.now() + 100 * 60_000;
  while (pending.size) {
    for (const bridgeId of pending) {
      const current = readCurrent(store, bridgeUnit, bridgeId);
      if (current?.record.sourceCommit === sourceCommit) pending.delete(bridgeId);
    }
    if (!pending.size) break;
    requireValue(Date.now() < deadline, `Timed out waiting for feature bridges: ${[...pending].join(', ')}`);
    console.error(`Waiting for verified bridges: ${[...pending].join(', ')}`);
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
}
