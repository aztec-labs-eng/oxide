import {
  type Client,
  type ParsedSpec,
  type PreparedResource,
  type StateFile,
  executionWaves,
  transactionFor,
  verifyResource,
} from 'etherplan';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type Hex, createPublicClient, getContractAddress, http } from 'viem';

import { type L2Deployment, bridgeUnit } from '../bridge/bridge_receipt.js';
import { publishLockedL2Token } from '../bridge/deploy_l2_token.js';
import { recordedL2Token } from '../bridge/check_checkpointed_l2_token.js';
import { deploymentSeedSha256, readSeedDocument } from '../bridge/parse_bridge_seed.js';
import { portalBinding, requirePortalCreation, verifyPortalCreation } from '../bridge/portal_binding.js';
import { runBridgeFactory } from '../bridge/prepare_bridge_inputs.js';
import { builtTokenArtifact, parseTokenImmutables, predictTokenInstance } from '../bridge/token_immutables.js';
import { publishL2Broadcaster } from '../channel/deploy_l2_broadcaster.js';
import { type FeaturePins, readFeaturePin, withPinFork } from '../feature/feature_pins.js';
import {
  bytes32,
  cleanCommit,
  parseJson,
  record,
  requireIgnoredOutput,
  requireValue,
  run,
  stringField,
} from '../lib/commands.js';
import { l1Rpc } from '../lib/l2.js';
import { readCurrent, s3Store } from '../lib/unit_record.js';
import { ethpvars, liveCodeHash, writeJson } from '../names/common.js';
import {
  prepareRootInputs,
  requireRootPredictions,
  rootFactoryInputs,
  rootInputs,
  rootResources,
  rootSelection,
} from './prepare_root_inputs.js';
import { readRootState } from './root_result.js';

const zeroHash = `0x${'00'.repeat(32)}`;
const anvilKey = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const featureModules = ['across', 'cctp', 'swap', 'migration', 'multistep', 'sky'];

// Compile the checked-in root with empty instance sets. This predicts only the factory, with the exact same
// declarations, salts and inputs that the complete root uses. It is never planned or applied independently.
export async function predictRootBindings(selectionValue: unknown, bucket: string, directory: string) {
  const selected = rootSelection(selectionValue);
  const factory = rootFactoryInputs(selected, bucket);
  const common = factory.variables;
  const vars = path.join(directory, 'factory.ethpvars');
  writeFileSync(
    vars,
    ethpvars({
      ...common,
      operationExecutorCodeHash: null,
      bridges: {},
      channels: {},
      accounts: {},
      forwardingTables: {},
      nameCores: {},
      nameRows: {},
      acrossFeatures: {},
      cctpFeatures: {},
      swapFeatures: {},
      migrationFeatures: {},
      multistepFeatures: {},
      skyFeatures: {},
    }),
    { mode: 0o600 },
  );
  const { spec, resources } = await rootResources(vars);
  const instance = spec.modules!.instances.find(item => item.path.length === 1 && item.path[0] === 'bridgeFactory')!;
  const bridgeFactory = Object.fromEntries(
    Object.entries(instance.resources.contract!).map(([name, id]) => {
      const resource = resources.find(item => item.id === id);
      requireValue(
        resource?.kind === 'contract' && resource.salt && resource.initcodeHash,
        `missing factory prediction ${name}`,
      );
      return [name, { address: resource.address, salt: resource.salt, initcodeHash: resource.initcodeHash }];
    }),
  );
  const addresses = {
    ...common,
    portalFactory: bridgeFactory.portalFactory!.address,
    teeRegistry: bridgeFactory.teeRegistry!.address,
    frozenNotesVerifier: bridgeFactory.frozenNotesVerifier!.address,
    frozenDepositsVerifier: bridgeFactory.frozenDepositsVerifier!.address,
    unprocessedDepositVerifier: bridgeFactory.unprocessedDepositVerifier!.address,
  };
  if (factory.previous) {
    const fixed = {
      portalFactory: addresses.portalFactory,
      teeRegistry: addresses.teeRegistry,
      certManager: common.bridgeFactory.teeAttestation?.certManagerAddress ?? bridgeFactory.certManager!.address,
      nitroValidator:
        common.bridgeFactory.teeAttestation?.nitroValidatorAddress ?? bridgeFactory.nitroValidator!.address,
      frozenNotesRefundVerifier: addresses.frozenNotesVerifier,
      frozenDepositsRefundVerifier: addresses.frozenDepositsVerifier,
      unprocessedDepositRefundVerifier: addresses.unprocessedDepositVerifier,
    };
    for (const [name, address] of Object.entries(fixed))
      requireValue(
        address.toLowerCase() === factory.previous.record[name as keyof typeof fixed].toLowerCase(),
        `factory ${name} prediction differs from its published revision`,
      );
  }
  const { classId } = await builtTokenArtifact();
  const store = s3Store(bucket, selected.environment);
  const bridges: Record<
    string,
    {
      id: string;
      seedSha256: string;
      portal: string;
      portalInitcodeHash: string;
      l2Token: string;
      l2Deployment: Omit<L2Deployment, 'locked' | 'verifiedAt'>;
    }
  > = {};
  for (const [key, id] of Object.entries(selected.bridgeIds)) {
    runBridgeFactory(store, id, selected.factoryId);
    const document = readSeedDocument(selected.environment, id, selected.factoryId);
    const seed = document.deployment;
    requireValue(seed.rollupVersion === common.rollupVersion, `bridge ${id} serves another L2 than its factory`);
    for (const [at, codeHash] of [
      [seed.underlyingAddress, seed.underlyingCodeHash],
      [seed.withdrawalPriceFeedAddress, seed.withdrawalPriceFeedCodeHash],
    ])
      requireValue(
        liveCodeHash(at!, l1Rpc()).toLowerCase() === codeHash!.toLowerCase(),
        `external ${at} differs from bridge ${id}'s seed`,
      );
    const predicted = portalBinding(addresses, seed);
    const immutables = parseTokenImmutables({
      portal: predicted.portal,
      teeRegistry: addresses.teeRegistry,
      ...document.token,
      maxNoteAmount: seed.txAmountCap,
    });
    const token = await predictTokenInstance(classId, immutables);
    const seedSha256 = deploymentSeedSha256(document);
    const previous = readCurrent(store, bridgeUnit, id);
    if (previous) {
      requireValue(
        previous.record.seed.sha256 === seedSha256 &&
          previous.record.portal.toLowerCase() === predicted.portal.toLowerCase() &&
          previous.record.token.toLowerCase() === token.address.toString().toLowerCase(),
        `seed, Portal and L2 token are fixed for bridge ${id}`,
      );
      recordedL2Token(previous.record, classId, immutables);
      verifyPortalCreation(
        l1Rpc(),
        previous.record.portalDeployment.transactionHash,
        {
          portalFactory: addresses.portalFactory,
          portal: predicted.portal,
          underlying: seed.underlyingAddress,
          l2Token: token.address.toString(),
          txAmountCap: seed.txAmountCap,
          rate: seed.rate,
          globalLimit: seed.globalLimit,
        },
        previous.record.portalDeployment.codeHash,
      );
    }
    bridges[key] = {
      id,
      seedSha256,
      portal: predicted.portal,
      portalInitcodeHash: predicted.initcodeHash,
      l2Token: token.address.toString(),
      l2Deployment: {
        address: token.address.toString(),
        classId,
        immutables,
        immutablesHash: token.immutablesHash.toString(),
      },
    };
  }
  requireValue(
    new Set(Object.values(bridges).map(item => item.portal.toLowerCase())).size === Object.keys(bridges).length,
    'two selected bridges predict the same Portal',
  );
  return { selection: selected.selection, bridgeFactory, bridges, chainId: common.chainId, rollup: common.rollup };
}

type RootPins = { bridges: Record<string, { portalCodeHash: string }>; features: Record<string, FeaturePins> };

const same = (a: unknown, b: unknown) => String(a ?? null).toLowerCase() === String(b ?? null).toLowerCase();

// The pin targets of the root: its Portals and its feature contracts with a pinned runtime.
function pinTargets(spec: ParsedSpec, resources: PreparedResource[]) {
  const instances = spec.modules!.instances;
  const portals = instances.filter(item => item.path[0] === 'portal');
  const features = instances.filter(item => featureModules.includes(String(item.path[0])));
  const pinnedIds = features
    .flatMap(item => Object.values(item.resources.contract ?? {}))
    .filter(id =>
      resources.some(item => item.id === id && item.kind === 'contract' && item.creationProofMode === 'pinned-runtime'),
    );
  return { portals, features, pinnedIds };
}

// The pins of a root whose pin targets are all retained. A target is retained when the completed root state has it
// at the same address, with the same salt and initcode. A pinned parent must also have the same factory and the same
// children of its constructor. Etherplan proved these code hashes when the apply completed, and its plan compares
// the live code with them again. If one target is not retained, this gives no pins and the fork measures all.
export function retainedRootPins(
  spec: ParsedSpec,
  resources: PreparedResource[],
  state: StateFile | null,
  chain: StateFile['chain'],
): RootPins | undefined {
  if (!state || state.chain.id !== chain.id || !same(state.chain.genesisHash, chain.genesisHash)) return undefined;
  const { portals, features, pinnedIds } = pinTargets(spec, resources);
  const saved = state.resources as Record<string, StateFile['resources'][keyof StateFile['resources']] | undefined>;
  const retained = (id: string) => {
    const resource = resources.find(item => item.id === id);
    const record = saved[id];
    return resource?.kind === 'contract' &&
      record?.codeHash &&
      same(record.address, resource.address) &&
      same(record.salt, resource.salt) &&
      same(record.initcodeHash, resource.initcodeHash)
      ? { resource, proof: record.creationProof, codeHash: record.codeHash.toLowerCase() }
      : undefined;
  };
  const pins: RootPins = { bridges: {}, features: {} };
  for (const portal of portals) {
    const found = retained(portal.resources.contract!.portal!);
    if (!found) return undefined;
    pins.bridges[(portal.path[1] as { key: string }).key] = { portalCodeHash: found.codeHash };
  }
  for (const instance of features) {
    const feature = (pins.features[(instance.path[1] as { key: string }).key] ??= {});
    for (const [name, id] of Object.entries(instance.resources.contract ?? {})) {
      if (!pinnedIds.includes(id)) continue;
      const found = retained(id);
      if (!found) return undefined;
      const { resource, proof } = found;
      const { salt, initcodeHash } = resource;
      const declared = resource.createdCode ?? [];
      if (
        !salt ||
        !initcodeHash ||
        proof?.kind !== 'create2' ||
        proof.method !== 'pinned-runtime' ||
        !same(proof.factory.address, resource.factory?.address) ||
        !same(proof.factory.codeHash, resource.factory?.codeHash) ||
        proof.createdCode.length !== declared.length ||
        !proof.createdCode.every(
          (child, index) =>
            child.getter === declared[index]!.getter &&
            child.createNonce === declared[index]!.createNonce &&
            same(child.address, getContractAddress({ from: resource.address, nonce: BigInt(child.createNonce) })),
        )
      )
        return undefined;
      feature[name] = {
        address: resource.address,
        salt,
        initcodeHash,
        codeHash: found.codeHash,
        created: proof.createdCode.map(({ getter, createNonce, address, codeHash }) => ({
          getter,
          createNonce,
          address: address.toLowerCase(),
          codeHash: codeHash.toLowerCase(),
        })),
      };
    }
  }
  return pins;
}

// Execute only the prerequisites of Portals and pinned feature parents, on the throwaway chain. Etherplan supplies
// resource resolution and execution order. It also verifies existing code before any measured hash becomes a pin.
export async function measureRootPins(
  spec: ParsedSpec,
  resources: PreparedResource[],
  owner: string,
  rpc: string,
): Promise<RootPins> {
  const { portals, features, pinnedIds } = pinTargets(spec, resources);
  const targets = [...portals.map(item => item.resources.contract!.portal!), ...pinnedIds];
  const required = new Set<string>();
  const include = (id: string) => {
    if (required.has(id)) return;
    const resource = resources.find(item => item.id === id);
    requireValue(resource, `missing pin prerequisite ${id}`);
    required.add(id);
    resource.dependencies.forEach(include);
  };
  targets.forEach(include);
  const ordered = executionWaves(resources.map(item => ({ ...item, action: 'verify' as const })));
  requireValue(ordered.deferred.length === 0, 'root pin prerequisites cannot be ordered');
  // Etherplan and the deployer pin different viem versions; their public RPC methods have the same wire contract.
  const client = createPublicClient({ transport: http(rpc) }) as unknown as Client;
  const cast = (args: string[]) => run('cast', [...args, '--rpc-url', rpc]).stdout.trim();
  cast(['rpc', 'anvil_impersonateAccount', owner]);
  cast(['rpc', 'anvil_setBalance', owner, '0x56bc75e2d63100000']);
  const pins: Record<string, FeaturePins> = {};
  const bridges: Record<string, { portalCodeHash: string }> = {};
  for (const id of ordered.waves.flat().filter(id => required.has(id))) {
    let resource = resources.find(item => item.id === id)!;
    let transactionHash: `0x${string}` | undefined;
    if (resource.kind === 'call') {
      const portal = portals.find(item => item.resources.call?.deployPortal === id);
      requireValue(portal && resource.method === 'deployPortal', `unexpected call in pin prerequisites: ${id}`);
      const address = resource.after.address!;
      if (cast(['code', address]) === '0x') {
        const tx = transactionFor(resource);
        const receipt = parseJson(
          cast(['send', tx.to, tx.data, '--from', owner, '--unlocked', '--json']),
          'local Portal receipt',
        );
        const caps = resource.args[2] as string[];
        requirePortalCreation(
          receipt,
          {
            portalFactory: tx.to,
            portal: address,
            underlying: String(resource.args[0]),
            l2Token: String(resource.args[1]),
            txAmountCap: String(caps[0]),
            rate: String(caps[1]),
            globalLimit: String(caps[2]),
          },
          liveCodeHash(address, rpc),
        );
      }
    } else if (resource.kind === 'contract') {
      if (!resource.createdBy && cast(['code', resource.address]) === '0x') {
        const tx = transactionFor(resource);
        const receipt = record(
          parseJson(cast(['send', tx.to, tx.data, '--private-key', anvilKey, '--json']), 'local deployment receipt'),
          'local deployment receipt',
        );
        transactionHash = stringField(
          receipt.transactionHash,
          'local deployment transaction',
          bytes32,
        ) as `0x${string}`;
      }
      if (pinnedIds.includes(resource.id)) {
        requireValue(resource.salt && resource.initcodeHash, `${id} has no CREATE2 identity`);
        const pin = readFeaturePin(
          rpc,
          { address: resource.address, salt: resource.salt, initcodeHash: resource.initcodeHash },
          resource.createdCode ?? [],
        );
        const instance = features.find(item => Object.values(item.resources.contract ?? {}).includes(resource.id))!;
        const key = (instance.path[1] as { key: string }).key;
        const name = Object.entries(instance.resources.contract!).find(([, id]) => id === resource.id)![0];
        (pins[key] ??= {})[name] = pin;
        resource = {
          ...resource,
          expectedCodeHash: pin.codeHash as `0x${string}`,
          createdCode: pin.created.map(item => ({
            ...item,
            address: item.address as `0x${string}`,
            codeHash: item.codeHash as `0x${string}`,
          })),
        };
      } else if (resource.createdBy) {
        const portal = portals.find(item => item.resources.contract?.portal === id)!;
        const key = (portal.path[1] as { key: string }).key;
        const portalCodeHash = liveCodeHash(resource.address, rpc);
        bridges[key] = { portalCodeHash };
        resource = { ...resource, expectedCodeHash: portalCodeHash as `0x${string}` };
      }
    }
    const verified = await verifyResource(
      resource,
      client,
      resource.kind === 'contract' && resource.creationProofMode === 'pinned-runtime'
        ? { simulate: false }
        : { transactionHash },
    );
    requireValue(verified.status === 'verified', `${id} failed local pin verification: ${JSON.stringify(verified)}`);
  }
  for (const instance of features) pins[(instance.path[1] as { key: string }).key] ??= {};
  return { bridges, features: pins };
}

// predict_root_bindings SELECTION_JSON OUTPUT_DIR RELEASES_BUCKET. The output gives deploy_l2_token its immutable
// inputs before any L1 resource exists. The existing command remains responsible for publication and the lock.
export async function predictRootBindingsCommand(args: string[]): Promise<void> {
  const [selectionFile, directory, bucket, ...extra] = args;
  requireValue(
    selectionFile && directory && bucket && extra.length === 0,
    'usage: predict_root_bindings SELECTION_JSON OUTPUT_DIR RELEASES_BUCKET',
  );
  const { out } = await writeRootPredictions(selectionFile, directory, bucket);
  console.log(JSON.stringify({ predictionsFile: path.join(out, 'predictions.json') }));
}

// Writes the predictions of the root to predictions.json in the output directory, and gives them.
async function writeRootPredictions(selectionFile: string, directory: string, bucket: string) {
  const sourceCommit = cleanCommit();
  const out = requireIgnoredOutput(directory, 'root binding directory');
  mkdirSync(out, { recursive: true });
  const temporary = mkdtempSync(path.join(out, '.predict-'));
  try {
    const predicted = await predictRootBindings(
      parseJson(readFileSync(selectionFile), 'root selection'),
      bucket,
      temporary,
    );
    writeJson(path.join(out, 'predictions.json'), { ...predicted, sourceCommit });
    return { out, predicted };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

// publish_root_l2 SELECTION_JSON OUTPUT_DIR RELEASES_BUCKET: predict_root_bindings, then the locked L2 token of each
// bridge and the Broadcaster of the channel, in one process. It writes predictions.json, l2-results.json with the
// token of each bridge key, and broadcaster.json. A bridge that has a revision keeps the token of that revision.
export async function publishRootL2(args: string[]): Promise<void> {
  const [selectionFile, directory, bucket, ...extra] = args;
  requireValue(
    selectionFile && directory && bucket && extra.length === 0,
    'usage: publish_root_l2 SELECTION_JSON OUTPUT_DIR RELEASES_BUCKET',
  );
  const { out, predicted } = await writeRootPredictions(selectionFile, directory, bucket);
  const store = s3Store(bucket, stringField(predicted.selection.environment, 'environment'));
  const results: Record<string, unknown> = {};
  for (const [key, bridge] of Object.entries(predicted.bridges)) {
    const current = readCurrent(store, bridgeUnit, bridge.id);
    results[key] = await publishLockedL2Token({
      immutables: bridge.l2Deployment.immutables,
      currentRecord: current && store.fetch(current.ref),
      expectedChainId: String(predicted.chainId),
      expectedRollup: predicted.rollup,
    });
  }
  writeJson(path.join(out, 'l2-results.json'), results);
  const channel = predicted.selection.channel;
  if (channel != null) {
    writeJson(path.join(out, 'broadcaster.json'), await publishL2Broadcaster(stringField(channel, 'channel ID')));
  }
  console.log(JSON.stringify({ l2ResultsFile: path.join(out, 'l2-results.json') }));
}

// prepare_root_bindings SELECTION_JSON L2_RESULTS_JSON OUTPUT_DIR RELEASES_BUCKET. L2 results are keyed by bridge
// key. Recompute the predictions, verify the checkpointed instances and locks, and measure pins on an L1 fork.
export async function prepareRootBindings(args: string[]): Promise<void> {
  const [selectionFile, resultsFile, directory, bucket, ...extra] = args;
  requireValue(
    selectionFile && resultsFile && directory && bucket && extra.length === 0,
    'usage: prepare_root_bindings SELECTION_JSON L2_RESULTS_JSON OUTPUT_DIR RELEASES_BUCKET',
  );
  const sourceCommit = cleanCommit();
  const out = requireIgnoredOutput(directory, 'root binding directory');
  mkdirSync(out, { recursive: true });
  const temporary = mkdtempSync(path.join(out, '.bindings-'));
  try {
    const selection = parseJson(readFileSync(selectionFile), 'root selection');
    const predicted = await predictRootBindings(selection, bucket, temporary);
    const results = record(parseJson(readFileSync(resultsFile), 'L2 results'), 'L2 results');
    requireValue(
      Object.keys(results).length === Object.keys(predicted.bridges).length &&
        Object.keys(results).every(key => Object.hasOwn(predicted.bridges, key)),
      'L2 results differ from selected bridges',
    );
    const bridges: Record<
      string,
      (typeof predicted.bridges)[string] & { portalCodeHash: string; l2Deployment: L2Deployment }
    > = {};
    for (const [key, bridge] of Object.entries(predicted.bridges)) {
      const result = record(results[key], `L2 result ${key}`);
      const token = recordedL2Token(
        { l2Deployment: result },
        bridge.l2Deployment.classId,
        bridge.l2Deployment.immutables,
      );
      requireValue(
        token.address.toLowerCase() === bridge.l2Token.toLowerCase() &&
          token.immutablesHash.toLowerCase() === bridge.l2Deployment.immutablesHash.toLowerCase(),
        `L2 token ${key} differs from its prediction`,
      );
      requireValue(
        result.locked === true && result.verifiedAt === 'checkpointed',
        `L2 token ${key} is not locked and checkpointed`,
      );
      const l2Deployment: L2Deployment = { ...token, locked: true, verifiedAt: 'checkpointed' };
      if (result.action !== undefined) l2Deployment.action = stringField(result.action, 'L2 action');
      if (result.txHash !== undefined) l2Deployment.txHash = stringField(result.txHash, 'L2 transaction', bytes32);
      bridges[key] = { ...bridge, portalCodeHash: zeroHash, l2Deployment };
    }
    const bindings = { bridgeFactory: predicted.bridgeFactory, bridges, features: {} as Record<string, FeaturePins> };
    const prepared = await rootInputs(selection, bindings, bucket);
    const vars = path.join(temporary, 'root.ethpvars');
    writeFileSync(vars, ethpvars(prepared.variables), { mode: 0o600 });
    const { spec, resources } = await rootResources(vars);
    const chain = { id: prepared.common.chainId, genesisHash: prepared.evidence.bridgeFactory.genesisHash as Hex };
    const state = await readRootState(prepared.evidence.environment, chain);
    const retained = retainedRootPins(spec, resources, state, chain);
    console.error(retained ? 'Root pins come from the completed root state' : 'Root pins are measured on a fork');
    const measured =
      retained ??
      (await withPinFork(l1Rpc(), rpc =>
        measureRootPins(spec, resources, String(prepared.variables.portalOwner), rpc),
      ));
    for (const [key, pin] of Object.entries(measured.bridges))
      Object.assign(bridges[key]!, pin, { checkpoint: prepared.evidence.bridges[key]!.checkpoint });
    bindings.features = measured.features;
    requireRootPredictions(spec, resources, bindings, prepared.common);
    writeJson(path.join(out, 'bindings.json'), { ...bindings, sourceCommit });
    writeJson(path.join(out, 'predictions.json'), { ...predicted, sourceCommit });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ bindingsFile: path.join(out, 'bindings.json') }));
}

// prepare_root SELECTION_JSON L2_RESULTS_JSON OUTPUT_DIR RELEASES_BUCKET: prepare_root_bindings, then
// prepare_root_inputs with the bindings that it wrote. One process does both, so it makes one time each calculation
// that the two need.
export async function prepareRoot(args: string[]): Promise<void> {
  const [selectionFile, resultsFile, directory, bucket, ...extra] = args;
  requireValue(
    selectionFile && resultsFile && directory && bucket && extra.length === 0,
    'usage: prepare_root SELECTION_JSON L2_RESULTS_JSON OUTPUT_DIR RELEASES_BUCKET',
  );
  await prepareRootBindings([selectionFile, resultsFile, directory, bucket]);
  await prepareRootInputs([selectionFile, path.join(directory, 'bindings.json'), directory, bucket]);
}
