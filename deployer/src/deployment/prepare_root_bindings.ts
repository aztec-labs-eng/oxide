import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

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
import { isDeepStrictEqual } from 'node:util';
import { type Hex, createPublicClient, http, keccak256 } from 'viem';

import { type L2Deployment, bridgeUnit } from '../bridge/bridge_receipt.js';
import { localNetwork, recordedL2Token } from '../bridge/check_checkpointed_l2_token.js';
import {
  type DeployerAccount,
  deployerAccount,
  publishLockedL2Token,
  requireAztecNode,
} from '../bridge/deploy_l2_token.js';
import { deploymentSeedSha256, readSeedDocument } from '../bridge/parse_bridge_seed.js';
import {
  noDepositAuth,
  portalCallTerms,
  portalTerms,
  predictPortal,
  requirePortalCreation,
  verifyPortalCreation,
} from '../bridge/portal_binding.js';
import { runBridgeFactory } from '../bridge/prepare_bridge_inputs.js';
import { builtTokenArtifact, parseTokenImmutables, predictTokenInstance } from '../bridge/token_immutables.js';
import { readBridgeFactorySeedDocument } from '../bridge_factory/parse_bridge_factory_seed.js';
import {
  type VerificationDeployment,
  builtVerificationArtifacts,
  parseVerificationDeployment,
  predictVerification,
  publishDepositLimits,
  publishVerification,
  requireVerificationGrowth,
} from '../bridge_factory/verification.js';
import { withLocalAnvil } from '../lib/anvil.js';
import { deploymentAztecNode } from '../lib/aztec_node.js';
import {
  bytes32,
  cleanCommit,
  ethpvars,
  liveCodeHash,
  liveDecimals,
  parseJson,
  record,
  requireIgnoredOutput,
  requireValue,
  run,
  stringField,
  writeJson,
} from '../lib/commands.js';
import { l1Rpc } from '../lib/l2.js';
import { readCurrent, s3Store } from '../lib/unit_record.js';
import {
  portalInstances,
  prepareRootInputs,
  requireRootPredictions,
  rootFactoryInputs,
  rootInputs,
  rootResources,
  rootSelection,
} from './prepare_root_inputs.js';
import { readRootState } from './root_result.js';
import { requireRootWorkspace, rootWorkspace } from './root_workspace.js';

const zeroHash = `0x${'00'.repeat(32)}`;
// The first account of the default Anvil mnemonic. A local Anvil chain funds it.
export const anvilKey = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
type RootPredictions = Awaited<ReturnType<typeof predictRootBindings>>;

// Compile the checked-in root with no bridge. This predicts only the contracts of the bridge factory, with the exact
// same declarations, salts and inputs that the complete root uses: their constructors do not take a Portal value. It is
// never planned or applied independently.
export async function predictBridgeFactory(
  common: ReturnType<typeof rootFactoryInputs>['variables'],
  directory: string,
) {
  const vars = path.join(directory, 'factory.ethpvars');
  writeFileSync(vars, ethpvars({ ...common, bridges: {} }), { mode: 0o600 });
  const { spec, resources } = await rootResources(vars);
  const prediction = (id: string, name: string) => {
    const resource = resources.find(item => item.id === id);
    requireValue(
      resource?.kind === 'contract' && resource.salt && resource.initcodeHash,
      `missing factory prediction ${name}`,
    );
    return { address: resource.address, salt: resource.salt, initcodeHash: resource.initcodeHash };
  };
  const instance = spec.modules!.instances.find(item => item.path.length === 1 && item.path[0] === 'bridgeFactory')!;
  const bridgeFactory = Object.fromEntries(
    Object.entries(instance.resources.contract!).map(([name, id]) => [name, prediction(id, name)]),
  );
  const addresses = {
    ...common,
    portalFactory: bridgeFactory.portalFactory!.address,
    teeRegistry: bridgeFactory.teeRegistry!.address,
    frozenNotesVerifier: bridgeFactory.frozenNotesVerifier!.address,
    frozenDepositsVerifier: bridgeFactory.frozenDepositsVerifier!.address,
    unprocessedDepositVerifier: bridgeFactory.unprocessedDepositVerifier!.address,
  };
  return { bridgeFactory, addresses };
}

// The predictions of the root. A new bridge factory whose seed has `verification` needs `owner`: the L2 account that
// owns its L2 contracts. A revision fixes the owner, so a run with another L2 deployer account keeps the recorded
// contracts.
export async function predictRootBindings(
  selectionValue: unknown,
  bucket: string,
  directory: string,
  owner?: string,
) {
  const selected = rootSelection(selectionValue);
  const factory = rootFactoryInputs(selected, bucket);
  const common = factory.variables;
  const store = s3Store(bucket, selected.environment);
  const documents = Object.fromEntries(
    Object.entries(selected.bridgeIds).map(([key, id]) => {
      runBridgeFactory(store, id, selected.factoryId);
      return [key, readSeedDocument(selected.environment, id, selected.factoryId)];
    }),
  );
  const { bridgeFactory, addresses } = await predictBridgeFactory(common, directory);
  // The L2 contracts of the bridge factory. Each Portal of the factory commits to its DepositAuth.
  const verificationSeed = factory.document.verification;
  const recorded = factory.previous?.record.verification;
  let verification: VerificationDeployment | undefined;
  if (verificationSeed) {
    const verificationOwner = recorded?.owner ?? owner;
    requireValue(verificationOwner, `bridge factory ${selected.factoryId} needs the owner of its L2 contracts`);
    verification = await predictVerification(
      await builtVerificationArtifacts(),
      selected.environment,
      selected.factoryId,
      verificationOwner,
      verificationSeed,
    );
  }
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
    // The L2 contracts keep what the factory recorded, and the seed can only add providers, policies and tiers.
    requireValue(
      (recorded === undefined) === (verification === undefined),
      `the L2 contracts of factory ${selected.factoryId} are fixed: its seed cannot add or remove verification`,
    );
    if (recorded && verification) requireVerificationGrowth(recorded, verification);
  }
  const { classId } = await builtTokenArtifact();
  const bridges: Record<
    string,
    {
      id: string;
      seedSha256: string;
      portal: string;
      portalInitcodeHash: string;
      // The DepositAuth that the Portal names, or zero for none.
      depositAuth: string;
      l2Token: string;
      l2Deployment: Omit<L2Deployment, 'locked' | 'verifiedAt'>;
    }
  > = {};
  for (const [key, id] of Object.entries(selected.bridgeIds)) {
    const document = documents[key]!;
    const seed = document.deployment;
    requireValue(seed.rollupVersion === common.rollupVersion, `bridge ${id} serves another L2 than its factory`);
    requireValue(
      liveCodeHash(seed.underlyingAddress, l1Rpc()).toLowerCase() === seed.underlyingCodeHash.toLowerCase(),
      `external ${seed.underlyingAddress} differs from bridge ${id}'s seed`,
    );
    requireValue(
      liveDecimals(seed.underlyingAddress, l1Rpc()) === document.token.decimals,
      `bridge ${id}'s L2 token decimals differ from its underlying ${seed.underlyingAddress}`,
    );
    const previous = readCurrent(store, bridgeUnit, id);
    const terms = portalTerms(seed, addresses.portalFactory, verification?.depositAuth.address);
    const predicted = predictPortal(addresses, terms);
    const immutables = parseTokenImmutables({
      portal: predicted.portal,
      teeRegistry: addresses.teeRegistry,
      ...document.token,
      maxNoteAmount: seed.txAmountCap,
    });
    const token = await predictTokenInstance(classId, immutables);
    const seedSha256 = deploymentSeedSha256(document);
    if (previous) {
      if (rootWorkspace(selected.environment) !== selected.environment)
        requireRootWorkspace(selected.environment, previous.record.workspace);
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
        { ...terms, portal: predicted.portal, l2Token: token.address.toString() },
        previous.record.portalDeployment.codeHash,
      );
    }
    bridges[key] = {
      id,
      seedSha256,
      portal: predicted.portal,
      portalInitcodeHash: predicted.initcodeHash,
      depositAuth: terms.depositAuth,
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
  return {
    selection: selected.selection,
    environment: selected.environment,
    bridgeFactory,
    ...(verification ? { bridgeFactoryL2: { verification } } : {}),
    bridges,
    chainId: common.chainId,
    rollup: common.rollup,
  };
}

type RootPins = { bridges: Record<string, { portalCodeHash: string }> };

const same = (a: unknown, b: unknown) => String(a ?? null).toLowerCase() === String(b ?? null).toLowerCase();

// The pins of a root whose Portals are all retained. A Portal is retained when the completed root state has it at the
// same address. Etherplan proved its code hash when the apply completed, and its plan compares the live code with it
// again. If one Portal is not retained, this gives no pins and the fork measures all.
export function retainedRootPins(
  spec: ParsedSpec,
  resources: PreparedResource[],
  state: StateFile | null,
  chain: StateFile['chain'],
): RootPins | undefined {
  if (!state || state.chain.id !== chain.id || !same(state.chain.genesisHash, chain.genesisHash)) return undefined;
  const saved = state.resources as Record<string, StateFile['resources'][keyof StateFile['resources']] | undefined>;
  const pins: RootPins = { bridges: {} };
  for (const portal of portalInstances(spec)) {
    const id = portal.resources.contract!.portal!;
    const resource = resources.find(item => item.id === id);
    const record = saved[id];
    if (
      resource?.kind !== 'contract' ||
      !record?.codeHash ||
      !same(record.address, resource.address) ||
      !same(record.salt, resource.salt) ||
      !same(record.initcodeHash, resource.initcodeHash)
    )
      return undefined;
    pins.bridges[(portal.path[1] as { key: string }).key] = { portalCodeHash: record.codeHash.toLowerCase() };
  }
  return pins;
}

// Execute only the prerequisites of the Portals, on the throwaway chain. Etherplan supplies resource resolution and
// execution order. It also verifies existing code before any measured hash becomes a pin.
// A code hash is the hash of the code that eth_getCode returns. Once the fork mines a block, Anvil's eth_getProof gives
// the empty-code hash for an account that the fork has not written, so `cast codehash` would pin a live Portal to it.
export async function measureRootPins(
  spec: ParsedSpec,
  resources: PreparedResource[],
  owner: string,
  rpc: string,
): Promise<RootPins> {
  const portals = portalInstances(spec);
  const required = new Set<string>();
  const include = (id: string) => {
    if (required.has(id)) return;
    const resource = resources.find(item => item.id === id);
    requireValue(resource, `missing pin prerequisite ${id}`);
    required.add(id);
    resource.dependencies.forEach(include);
  };
  portals.forEach(item => include(item.resources.contract!.portal!));
  const ordered = executionWaves(resources.map(item => ({ ...item, action: 'verify' as const })));
  requireValue(ordered.deferred.length === 0, 'root pin prerequisites cannot be ordered');
  // Etherplan and the deployer pin different viem versions; their public RPC methods have the same wire contract.
  const client = createPublicClient({ transport: http(rpc) }) as unknown as Client;
  const cast = (args: string[]) => run('cast', [...args, '--rpc-url', rpc]).stdout.trim();
  const codeHash = (at: string) => keccak256(cast(['code', at]) as Hex);
  cast(['rpc', 'anvil_impersonateAccount', owner]);
  cast(['rpc', 'anvil_setBalance', owner, '0x56bc75e2d63100000']);
  const bridges: RootPins['bridges'] = {};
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
        requirePortalCreation(
          receipt,
          {
            ...portalCallTerms(tx.to, resource.args),
            portal: address,
            l2Token: String(resource.args[1]),
          },
          codeHash(address),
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
      if (resource.createdBy) {
        const portal = portals.find(item => item.resources.contract?.portal === id)!;
        const key = (portal.path[1] as { key: string }).key;
        const portalCodeHash = codeHash(resource.address);
        bridges[key] = { portalCodeHash };
        resource = { ...resource, expectedCodeHash: portalCodeHash as `0x${string}` };
      }
    }
    const verified = await verifyResource(resource, client, { transactionHash });
    requireValue(verified.status === 'verified', `${id} failed local pin verification: ${JSON.stringify(verified)}`);
  }
  return { bridges };
}

// predict_root_bindings SELECTION_JSON OUTPUT_DIR RELEASES_BUCKET. The output gives deploy_l2_token its immutable
// inputs before any L1 resource exists. The existing command remains responsible for publication and the lock.
export async function predictRootBindingsCommand(args: string[]): Promise<void> {
  const [selectionFile, directory, bucket, ...extra] = args;
  requireValue(
    selectionFile && directory && bucket && extra.length === 0,
    'usage: predict_root_bindings SELECTION_JSON OUTPUT_DIR RELEASES_BUCKET',
  );
  const { out } = await writeRootPredictions(
    parseJson(readFileSync(selectionFile), 'root selection'),
    directory,
    bucket,
  );
  console.log(JSON.stringify({ predictionsFile: path.join(out, 'predictions.json') }));
}

// Writes the predictions of the root to predictions.json in the output directory, and gives them.
async function writeRootPredictions(selection: unknown, directory: string, bucket: string, owner?: string) {
  const sourceCommit = cleanCommit();
  const out = requireIgnoredOutput(directory, 'root binding directory');
  mkdirSync(out, { recursive: true });
  const temporary = mkdtempSync(path.join(out, '.predict-'));
  try {
    const predicted = await predictRootBindings(selection, bucket, temporary, owner);
    writeJson(path.join(out, 'predictions.json'), { ...predicted, sourceCommit });
    return { out, predicted };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

// publish_root_l2 SELECTION_JSON OUTPUT_DIR RELEASES_BUCKET: predict_root_bindings, then the L2 step of the root, in
// one process: the L2 contracts of the bridge factory, the deposit limits of each bridge at its Portal, and the locked
// L2 token of each bridge. It writes predictions.json and l2-results.json: `bridgeFactory` with the L2 contracts of the
// bridge factory, when its seed has `verification`, and `bridges` with the token and the deposit limits of each bridge
// key. A bridge factory that has a revision keeps its L2 contracts and adds only the new providers, policies and tiers,
// and a bridge that has a revision keeps its token.
export async function publishRootL2(args: string[]): Promise<void> {
  const [selectionFile, directory, bucket, ...extra] = args;
  requireValue(
    selectionFile && directory && bucket && extra.length === 0,
    'usage: publish_root_l2 SELECTION_JSON OUTPUT_DIR RELEASES_BUCKET',
  );
  const selection = parseJson(readFileSync(selectionFile), 'root selection');
  const selected = rootSelection(selection);
  // The L2 deployer account owns the L2 contracts of a new bridge factory, so the predictions need its address. One
  // wallet serves the predictions and the L2 contracts of the bridge factory.
  const factoryL2 = async (deployer?: L2Deployer) => {
    const owner = deployer?.account.address.toString();
    const { out, predicted } = await writeRootPredictions(selection, directory, bucket, owner);
    return { out, predicted, l2: await publishBridgeFactoryL2(predicted, deployer) };
  };
  const { out, predicted, l2 } = readBridgeFactorySeedDocument(selected.environment, selected.factoryId).verification
    ? await withL2Deployer(factoryL2)
    : await factoryL2();
  const store = s3Store(bucket, stringField(predicted.selection.environment, 'environment'));
  const tokens: Record<string, Record<string, unknown>> = {};
  for (const [key, bridge] of Object.entries(predicted.bridges)) {
    const current = readCurrent(store, bridgeUnit, bridge.id);
    tokens[key] = await publishLockedL2Token({
      immutables: bridge.l2Deployment.immutables,
      currentRecord: current && store.fetch(current.ref),
      expectedChainId: String(predicted.chainId),
      expectedRollup: predicted.rollup,
    });
  }
  writeJson(path.join(out, 'l2-results.json'), rootL2Results(l2, tokens));
  console.log(JSON.stringify({ l2ResultsFile: path.join(out, 'l2-results.json') }));
}

// The L2 results of the root: `bridgeFactory` with the L2 contracts of the bridge factory, when it has them, and
// `bridges` with the L2 token and the deposit limits of each bridge key.
export function rootL2Results(
  l2: {
    verification: VerificationDeployment | undefined;
    depositLimits: Record<string, Record<string, string> | undefined>;
  },
  tokens: Record<string, Record<string, unknown>>,
) {
  return {
    ...(l2.verification ? { bridgeFactory: { verification: l2.verification } } : {}),
    bridges: Object.fromEntries(
      Object.entries(tokens).map(([key, token]) => {
        const depositLimits = l2.depositLimits[key];
        return [key, { ...token, ...(depositLimits === undefined ? {} : { depositLimits }) }];
      }),
    ),
  };
}

// The L2 results that publish_root_l2 wrote.
export function parseRootL2Results(value: unknown) {
  const l2Results = record(value, 'L2 results');
  requireValue(
    Object.keys(l2Results).every(field => ['bridgeFactory', 'bridges'].includes(field)),
    'L2 results have unknown fields',
  );
  return {
    verification:
      l2Results.bridgeFactory === undefined
        ? undefined
        : parseVerificationDeployment(
            record(l2Results.bridgeFactory, 'L2 result of the bridge factory').verification,
            'L2 verification of the bridge factory',
          ),
    bridges: record(l2Results.bridges, 'L2 results of the bridges'),
  };
}

// The bindings of the root from its predictions and its L2 results, before the Portal pins. The L2 contracts of the
// bridge factory must be the predicted ones, and each L2 token the predicted token, locked at the checkpointed tip.
export function rootBindings(
  predicted: Pick<RootPredictions, 'bridgeFactory' | 'bridgeFactoryL2' | 'bridges'>,
  l2: ReturnType<typeof parseRootL2Results>,
) {
  requireValue(
    isDeepStrictEqual(l2.verification, predicted.bridgeFactoryL2?.verification),
    'the L2 contracts of the bridge factory differ from their prediction',
  );
  const results = l2.bridges;
  requireValue(
    Object.keys(results).length === Object.keys(predicted.bridges).length &&
      Object.keys(results).every(key => Object.hasOwn(predicted.bridges, key)),
    'L2 results differ from selected bridges',
  );
  const bridges: Record<
    string,
    RootPredictions['bridges'][string] & { portalCodeHash: string; l2Deployment: L2Deployment; depositLimits?: unknown }
  > = {};
  for (const [key, bridge] of Object.entries(predicted.bridges)) {
    const result = record(results[key], `L2 result ${key}`);
    const token = recordedL2Token({ l2Deployment: result }, bridge.l2Deployment.classId, bridge.l2Deployment.immutables);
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
    bridges[key] = {
      ...bridge,
      portalCodeHash: zeroHash,
      l2Deployment,
      ...(result.depositLimits === undefined ? {} : { depositLimits: result.depositLimits }),
    };
  }
  return {
    bridgeFactory: predicted.bridgeFactory,
    ...(l2.verification ? { bridgeFactoryL2: { verification: l2.verification } } : {}),
    bridges,
  };
}

type L2Deployer = { wallet: EmbeddedWallet; node: ReturnType<typeof deploymentAztecNode> } & DeployerAccount;

// Runs `action` with an ephemeral wallet on the Aztec node of the run and the L2 deployer account in it.
async function withL2Deployer<T>(action: (deployer: L2Deployer) => Promise<T>): Promise<T> {
  const local = localNetwork();
  const node = deploymentAztecNode(stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL'));
  const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: !local } });
  try {
    return await action({ wallet, node, ...(await deployerAccount(wallet, local)) });
  } finally {
    await wallet.stop();
  }
}

// The L2 contracts of the bridge factory, published and configured, and the deposit limits of each bridge whose Portal
// names the DepositAuth. A bridge factory with no L2 contracts has no Portal that names a DepositAuth, so the run reads
// and sends nothing on the L2.
async function publishBridgeFactoryL2(
  predicted: Awaited<ReturnType<typeof predictRootBindings>>,
  deployer: L2Deployer | undefined,
) {
  const depositLimits: Record<string, Record<string, string> | undefined> = {};
  const factoryL2 = predicted.bridgeFactoryL2;
  if (!factoryL2) return { verification: undefined, depositLimits };
  requireValue(deployer, 'the L2 contracts of the bridge factory need the L2 deployer account');
  const { wallet, node, account, fee } = deployer;
  // The node must serve the L2 of the bridge factory before the run reads or sends anything there.
  await requireAztecNode(node, localNetwork(), String(predicted.chainId), predicted.rollup);
  const sender = { wallet, from: account.address, fee };
  const built = await builtVerificationArtifacts();
  const verification = await publishVerification({ ...sender, node, built, expected: factoryL2.verification });
  const factoryId = rootSelection(predicted.selection).factoryId;
  for (const [key, bridge] of Object.entries(predicted.bridges))
    if (bridge.depositAuth !== noDepositAuth)
      depositLimits[key] = await publishDepositLimits({
        bridgeId: bridge.id,
        portal: bridge.portal,
        limits: readSeedDocument(predicted.environment, bridge.id, factoryId).verification?.depositLimits,
        depositAuth: { ...sender, node, built, verification },
      });
  return { verification, depositLimits };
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
    const l2 = parseRootL2Results(parseJson(readFileSync(resultsFile), 'L2 results'));
    // The prediction commits to the owner of the L2 contracts of the bridge factory, as publish_root_l2 published
    // them, so it must give the same contracts. prepare_root_inputs checks that they are published.
    const predicted = await predictRootBindings(selection, bucket, temporary, l2.verification?.owner);
    const bindings = rootBindings(predicted, l2);
    const { bridges } = bindings;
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
      (await withLocalAnvil(l1Rpc(), rpc =>
        measureRootPins(spec, resources, String(prepared.variables.portalOwner), rpc),
      ));
    for (const [key, pin] of Object.entries(measured.bridges))
      Object.assign(bridges[key]!, pin, { checkpoint: prepared.evidence.bridges[key]!.checkpoint });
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
