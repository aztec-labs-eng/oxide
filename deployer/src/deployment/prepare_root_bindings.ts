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
import { type Hex, createPublicClient, http } from 'viem';

import { type L2Deployment, bridgeUnit, recordedVerificationMatches } from '../bridge/bridge_receipt.js';
import { localNetwork, recordedL2Token } from '../bridge/check_checkpointed_l2_token.js';
import {
  type DeployerAccount,
  deployerAccount,
  publishLockedL2Token,
  requireAztecNode,
} from '../bridge/deploy_l2_token.js';
import {
  type VerifiedBridgeSeed,
  deploymentSeedSha256,
  isVerifiedSeed,
  readSeedDocument,
} from '../bridge/parse_bridge_seed.js';
import {
  type PortalBinding,
  type PortalTerms,
  portalBinding,
  requirePortalCreation,
  verifiedPortalBinding,
  verifyPortalCreation,
} from '../bridge/portal_binding.js';
import { runBridgeFactory, verifiedBridgeVariables } from '../bridge/prepare_bridge_inputs.js';
import { builtTokenArtifact, parseTokenImmutables, predictTokenInstance } from '../bridge/token_immutables.js';
import {
  type VerificationDeployment,
  builtVerificationArtifacts,
  parseVerificationDeployment,
  predictVerification,
  publishVerification,
  verifyPublishedVerification,
} from '../bridge/verification.js';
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
  prepareRootInputs,
  requireRootPredictions,
  rootFactoryInputs,
  rootInputs,
  rootResources,
  rootSelection,
} from './prepare_root_inputs.js';
import { readRootState } from './root_result.js';

const zeroHash = `0x${'00'.repeat(32)}`;
// The first account of the default Anvil mnemonic. A local Anvil chain funds it.
export const anvilKey = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

// Compile the checked-in root with no bridge, and with placeholder Portals for the verified bridges. This predicts only
// the factory and the VerifiedPortalFactory of each verified bridge, with the exact same declarations, salts and inputs
// that the complete root uses: their constructors do not take a Portal value. It is never planned or applied
// independently.
export async function predictBridgeFactory(
  common: ReturnType<typeof rootFactoryInputs>['variables'],
  directory: string,
  verifiedBridges: Record<string, Record<string, unknown>> = {},
) {
  const vars = path.join(directory, 'factory.ethpvars');
  writeFileSync(vars, ethpvars({ ...common, bridges: {}, verifiedBridges }), { mode: 0o600 });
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
  const verifiedPortalFactories = Object.fromEntries(
    spec
      .modules!.instances.filter(item => item.path[0] === 'verifiedPortal')
      .map(item => {
        const key = (item.path[1] as { key: string }).key;
        return [key, prediction(item.resources.contract!.portalFactory!, `VerifiedPortalFactory of ${key}`)];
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
  return { bridgeFactory, addresses, verifiedPortalFactories };
}

// The root variables of a verified bridge before its Portal is known. Only its VerifiedPortalFactory is predicted from
// them, and that does not read these values.
const placeholderAddress = `0x${'00'.repeat(19)}01`;
const placeholderBytes32 = `0x${'00'.repeat(31)}01`;

// The predictions of the root. A new verified bridge needs `owners[key]`: the L2 account that owns its L2 contracts.
export async function predictRootBindings(
  selectionValue: unknown,
  bucket: string,
  directory: string,
  owners: Record<string, string> = {},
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
  const placeholders = Object.fromEntries(
    Object.entries(documents).flatMap(([key, document]) =>
      isVerifiedSeed(document.deployment)
        ? [
            [
              key,
              verifiedBridgeVariables(selected.environment, selected.bridgeIds[key]!, document, {
                portal: placeholderAddress,
                portalCodeHash: zeroHash,
                l2Token: placeholderBytes32,
                depositAuth: placeholderBytes32,
              }),
            ],
          ]
        : [],
    ),
  );
  const { bridgeFactory, addresses, verifiedPortalFactories } = await predictBridgeFactory(
    common,
    directory,
    placeholders,
  );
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
  const built = Object.keys(placeholders).length > 0 ? await builtVerificationArtifacts() : undefined;
  const bridges: Record<
    string,
    {
      id: string;
      seedSha256: string;
      portal: string;
      portalInitcodeHash: string;
      l2Token: string;
      l2Deployment: Omit<L2Deployment, 'locked' | 'verifiedAt'>;
      verification?: VerificationDeployment & {
        portalFactory: { address: string; salt: string; initcodeHash: string };
      };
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
    let predicted: { portal: string; initcodeHash: string };
    let terms: PortalTerms;
    let verification: (typeof bridges)[string]['verification'];
    if (isVerifiedSeed(seed)) {
      const portalFactory = verifiedPortalFactories[key]!;
      // A revision fixes the owner, so a run with another L2 deployer account keeps the recorded contracts.
      const owner = previous?.record.verification?.owner ?? owners[key];
      requireValue(owner, `verified bridge ${id} needs the owner of its L2 contracts`);
      const deployment = await predictVerification(
        built!,
        selected.environment,
        id,
        deploymentSeedSha256(document),
        owner,
        seed.verification,
      );
      verification = { ...deployment, portalFactory };
      predicted = verifiedPortalBinding(
        { ...addresses, portalFactory: portalFactory.address },
        seed,
        deployment.depositAuth.address,
      );
      terms = {
        portalFactory: portalFactory.address,
        underlying: seed.underlyingAddress,
        txAmountCap: seed.txAmountCap,
        depositAuth: deployment.depositAuth.address,
      };
    } else {
      predicted = portalBinding(addresses, seed);
      terms = {
        portalFactory: addresses.portalFactory,
        underlying: seed.underlyingAddress,
        txAmountCap: seed.txAmountCap,
        rate: seed.rate,
        globalLimit: seed.globalLimit,
      };
    }
    const immutables = parseTokenImmutables({
      portal: predicted.portal,
      teeRegistry: addresses.teeRegistry,
      ...document.token,
      maxNoteAmount: seed.txAmountCap,
    });
    const token = await predictTokenInstance(classId, immutables);
    const seedSha256 = deploymentSeedSha256(document);
    if (previous) {
      requireValue(
        previous.record.seed.sha256 === seedSha256 &&
          previous.record.portal.toLowerCase() === predicted.portal.toLowerCase() &&
          previous.record.token.toLowerCase() === token.address.toString().toLowerCase() &&
          recordedVerificationMatches(previous.record, verification),
        `seed, Portal, L2 token and L2 contracts are fixed for bridge ${id}`,
      );
      recordedL2Token(previous.record, classId, immutables);
      verifyPortalCreation(
        l1Rpc(),
        previous.record.portalDeployment.transactionHash,
        { ...terms, portal: predicted.portal, l2Token: token.address.toString() } as PortalBinding,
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
      ...(verification ? { verification } : {}),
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
    bridges,
    chainId: common.chainId,
    rollup: common.rollup,
  };
}

type RootPins = { bridges: Record<string, { portalCodeHash: string }> };

// The module instances that deploy a Portal: one for each bridge and one for each verified bridge.
const portalInstances = (spec: ParsedSpec) =>
  spec.modules!.instances.filter(item => ['portal', 'verifiedPortal'].includes(String(item.path[0])));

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
        const created = {
          portalFactory: tx.to,
          portal: address,
          underlying: String(resource.args[0]),
          l2Token: String(resource.args[1]),
        };
        const caps = resource.args[2];
        requirePortalCreation(
          receipt,
          portal.path[0] === 'verifiedPortal'
            ? { ...created, txAmountCap: String(caps), depositAuth: String(resource.args[3]) }
            : {
                ...created,
                txAmountCap: String((caps as string[])[0]),
                rate: String((caps as string[])[1]),
                globalLimit: String((caps as string[])[2]),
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
      if (resource.createdBy) {
        const portal = portals.find(item => item.resources.contract?.portal === id)!;
        const key = (portal.path[1] as { key: string }).key;
        const portalCodeHash = liveCodeHash(resource.address, rpc);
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
async function writeRootPredictions(
  selection: unknown,
  directory: string,
  bucket: string,
  owners: Record<string, string> = {},
) {
  const sourceCommit = cleanCommit();
  const out = requireIgnoredOutput(directory, 'root binding directory');
  mkdirSync(out, { recursive: true });
  const temporary = mkdtempSync(path.join(out, '.predict-'));
  try {
    const predicted = await predictRootBindings(selection, bucket, temporary, owners);
    writeJson(path.join(out, 'predictions.json'), { ...predicted, sourceCommit });
    return { out, predicted };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

// publish_root_l2 SELECTION_JSON OUTPUT_DIR RELEASES_BUCKET: predict_root_bindings, then the L2 contracts of each
// verified bridge and the locked L2 token of each bridge, in one process. It writes predictions.json and
// l2-results.json with the token of each bridge key, and the L2 contracts of each verified bridge. A bridge that has a
// revision keeps the token and the L2 contracts of that revision.
export async function publishRootL2(args: string[]): Promise<void> {
  const [selectionFile, directory, bucket, ...extra] = args;
  requireValue(
    selectionFile && directory && bucket && extra.length === 0,
    'usage: publish_root_l2 SELECTION_JSON OUTPUT_DIR RELEASES_BUCKET',
  );
  const selection = parseJson(readFileSync(selectionFile), 'root selection');
  const verified = verifiedKeys(selection);
  // The L2 deployer account owns the L2 contracts of a new verified bridge, so the predictions need its address.
  const owners =
    verified.length === 0
      ? {}
      : await withL2Deployer(async ({ account }) =>
          Object.fromEntries(verified.map(key => [key, account.address.toString()])),
        );
  const { out, predicted } = await writeRootPredictions(selection, directory, bucket, owners);
  const store = s3Store(bucket, stringField(predicted.selection.environment, 'environment'));
  const results: Record<string, unknown> = {};
  for (const [key, bridge] of Object.entries(predicted.bridges)) {
    const current = readCurrent(store, bridgeUnit, bridge.id);
    const verification = bridge.verification && {
      verification: await publishVerificationOf(bridge, current !== undefined, predicted),
    };
    results[key] = {
      ...(await publishLockedL2Token({
        immutables: bridge.l2Deployment.immutables,
        currentRecord: current && store.fetch(current.ref),
        expectedChainId: String(predicted.chainId),
        expectedRollup: predicted.rollup,
      })),
      ...verification,
    };
  }
  writeJson(path.join(out, 'l2-results.json'), results);
  console.log(JSON.stringify({ l2ResultsFile: path.join(out, 'l2-results.json') }));
}

// The keys of the selected bridges whose seeds are verified bridge seeds.
function verifiedKeys(selectionValue: unknown): string[] {
  const selected = rootSelection(selectionValue);
  return Object.entries(selected.bridgeIds)
    .filter(([, id]) => isVerifiedSeed(readSeedDocument(selected.environment, id, selected.factoryId).deployment))
    .map(([key]) => key);
}

// Runs `action` with an ephemeral wallet on the Aztec node of the run and the L2 deployer account in it.
async function withL2Deployer<T>(
  action: (
    context: { wallet: EmbeddedWallet; node: ReturnType<typeof deploymentAztecNode> } & DeployerAccount,
  ) => Promise<T>,
): Promise<T> {
  const local = localNetwork();
  const node = deploymentAztecNode(stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL'));
  const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: !local } });
  try {
    return await action({ wallet, node, ...(await deployerAccount(wallet, local)) });
  } finally {
    await wallet.stop();
  }
}

// The L2 contracts of one verified bridge, published and configured. A bridge with a revision keeps the contracts of
// that revision: the run only verifies them and sends no L2 transaction.
async function publishVerificationOf(
  bridge: Awaited<ReturnType<typeof predictRootBindings>>['bridges'][string],
  hasRevision: boolean,
  predicted: Awaited<ReturnType<typeof predictRootBindings>>,
) {
  const { portalFactory: _factory, ...expected } = bridge.verification!;
  // The node must serve the L2 of the bridge before the run reads or sends anything there.
  const node = deploymentAztecNode(stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL'));
  await requireAztecNode(node, localNetwork(), String(predicted.chainId), predicted.rollup);
  const seed = readSeedDocument(predicted.environment, bridge.id, rootSelection(predicted.selection).factoryId)
    .deployment as VerifiedBridgeSeed;
  if (hasRevision) {
    requireValue(
      await verifyPublishedVerification(node, expected),
      `the recorded L2 contracts of ${bridge.id} are not published at the checkpointed tip; ` +
        'this run sends no L2 transaction for a bridge that has a revision',
    );
    return expected;
  }
  return await withL2Deployer(async ({ wallet, account, fee }) => {
    const { txHashes: _hashes, ...published } = await publishVerification({
      node,
      wallet,
      from: account.address,
      fee,
      built: await builtVerificationArtifacts(),
      expected,
      seed: seed.verification,
      portal: bridge.portal,
    });
    return published;
  });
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
    const results = record(parseJson(readFileSync(resultsFile), 'L2 results'), 'L2 results');
    // The owner of the L2 contracts of each verified bridge, as publish_root_l2 published them. The prediction of the
    // bridge then commits to it, and the check of the published contracts below proves it.
    const owners = Object.fromEntries(
      Object.entries(results).flatMap(([key, result]) => {
        const verification = record(result, `L2 result ${key}`).verification;
        return verification === undefined
          ? []
          : [[key, parseVerificationDeployment(verification, `L2 verification ${key}`).owner]];
      }),
    );
    const predicted = await predictRootBindings(selection, bucket, temporary, owners);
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
      if (bridge.verification) {
        const { portalFactory: _factory, ...expected } = bridge.verification;
        requireValue(
          isDeepStrictEqual(parseVerificationDeployment(result.verification, `L2 verification ${key}`), expected),
          `the L2 contracts of ${key} differ from their prediction`,
        );
      } else requireValue(result.verification === undefined, `L2 result ${key} has L2 contracts of a verified bridge`);
      bridges[key] = { ...bridge, portalCodeHash: zeroHash, l2Deployment };
    }
    const bindings = { bridgeFactory: predicted.bridgeFactory, bridges };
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
