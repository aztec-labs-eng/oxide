import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { bridgeUnit } from '../bridge/bridge_receipt.js';
import { parseSeed } from '../bridge/parse_bridge_seed.js';
import { address, output, parseJson, requireIgnoredOutput, requireValue, stringField } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { registryL2 } from '../lib/l2.js';
import { bucketPattern } from '../lib/release_schema.js';
import { etherplanMixer, parseUnitId } from '../lib/unit_id.js';
import { type Requires, dependency, readCurrent, s3Store } from '../lib/unit_record.js';
import { featureBridgeRole, requireFeatureAnchor } from './feature_record.js';
import {
  configureVariables,
  declaredVariables,
  featureSeedFile,
  parseFeatureSeed,
  requireConfigureValues,
  requireFeatureProject,
} from './feature_seed.js';

// prepare_feature_inputs FEATURE_ID OUT_DIR RELEASES_BUCKET: writes the feature's Etherplan variables
// (feature.ethpvars) and the inputs of the later steps (inputs.json). The variables are the seed's own, the chain,
// the mixer, the owner (PORTAL_OWNER), and for each bound bridge the contracts of its current revision. The variables
// that the project's configure.sh declares go to `configure` in inputs.json.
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
  const seed = parseFeatureSeed(parseJson(readFileSync(featureSeedFile(environment, featureId)), 'feature seed'));
  const projectDirectory = requireFeatureProject(seed);
  const declared = declaredVariables(projectDirectory);
  const configured = configureVariables(projectDirectory);
  const l2 = registryL2(chain.registryAddress, seed.rollupVersion);
  const owner = stringField(process.env.PORTAL_OWNER, 'PORTAL_OWNER', address);
  const mixer = etherplanMixer(environment, 'feature', featureId);
  const store = s3Store(bucket, environment);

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
  // The deployer writes what the project declares; the project or its configure.sh must declare every seed variable.
  const undeclared = Object.keys(seed.variables).filter(name => !declared.has(name) && !configured.has(name));
  requireValue(undeclared.length === 0, `feature project ${seed.project} declares no ${undeclared.join(', ')}`);
  const all = [...variables, ...Object.entries(seed.variables)];
  requireConfigureValues(configured, new Map(all));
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
    configure: Object.fromEntries(all.filter(([name]) => configured.has(name))),
  };
  writeFileSync(path.join(out, 'inputs.json'), `${JSON.stringify(inputs, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify(inputs, null, 2));
}
