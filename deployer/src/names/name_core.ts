import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type Address, createPublicClient, http, parseAbi } from 'viem';

import { type BridgeReceipt, readBridge } from '../bridge/bridge_receipt.js';
import { type BridgeSeed, deploymentSeedSha256, parseSeed, parseSeedDocument, seedFile } from '../bridge/parse_bridge_seed.js';
import { type ChannelReceipt, channelUnit } from '../channel/channel_record.js';
import { address, cleanCommit, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';
import { type ChainIdentity, environmentChain, environmentName, requireSameL2 } from '../lib/environment.js';
import { type CatalogRef, fetchCatalogBytes, parseCatalogRef, sha256 } from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';
import {
  type Requires,
  type Store,
  type UnitRecord,
  type UnitSpec,
  dependency,
  parseRevisionRef,
  publishRevision,
  readCurrent,
  readRecord,
  readRequired,
  requireAnchor,
  requireDependency,
  s3Store,
  sameRef,
  unitDirectory,
} from '../lib/unit_record.js';
import { accountsUnit, readAccounts, type AccountsReceipt } from './accounts.js';
import {
  blessCalls,
  contractAddress,
  ethpvars,
  liveCall,
  liveCodeHash,
  nameOwner,
  readJson,
  releaseAddresses,
  replacedContracts,
  writeJson,
} from './common.js';

type Json = Record<string, unknown>;
const decimal = /^(0|[1-9][0-9]*)$/;

// The name-core seed: the fees the contracts take as constructor inputs.
export type NameCoreSeed = {
  depositFee: string;
  registrationMin: string;
  registrationFee: string;
  registrationDepositFee: string;
  metadataUpdateFee: string;
};

const feeFields = ['depositFee', 'registrationMin', 'registrationFee', 'registrationDepositFee', 'metadataUpdateFee'];

function positive(value: unknown, name: string): string {
  const text = stringField(value, name, decimal);
  requireValue(BigInt(text) > 0n, `${name} must be positive`);
  return text;
}

export function parseNameCoreSeedDocument(value: unknown): NameCoreSeed {
  const document = record(value, 'name-core seed');
  requireValue(
    Object.keys(document).length === 1 && 'deployment' in document,
    'name-core seed must contain only deployment',
  );
  const d = record(document.deployment, 'name-core seed deployment');
  requireValue(
    Object.keys(d).every(key => feeFields.includes(key)) &&
      feeFields.every(key => key in d),
    'name-core seed deployment has missing or unexpected fields',
  );
  const seed: NameCoreSeed = {
    depositFee: stringField(d.depositFee, 'deposit fee', decimal),
    registrationMin: positive(d.registrationMin, 'registration minimum'),
    registrationFee: positive(d.registrationFee, 'registration fee'),
    registrationDepositFee: stringField(d.registrationDepositFee, 'registration deposit fee', decimal),
    metadataUpdateFee: stringField(d.metadataUpdateFee, 'metadata update fee', decimal),
  };
  requireValue(
    BigInt(seed.registrationFee) >= BigInt(seed.registrationDepositFee),
    'registration fee cannot be below SIPA fee',
  );
  return seed;
}

export function readNameCoreSeed(environment: string, id: string): { seed: NameCoreSeed; sha256: string } {
  stringField(environment, 'environment', environmentName);
  parseUnitId('nameCore', id);
  const file = path.join(root, 'environments/deployments/seeds', environment, 'name-cores', `${id}.json`);
  requireValue(existsSync(file), `missing checked-in name-core seed: ${file}`);
  const bytes = readFileSync(file);
  return { seed: parseNameCoreSeedDocument(parseJson(bytes, 'name-core seed')), sha256: sha256(bytes) };
}

export function resolverPins(): { circuitSha256: string; vkSha256: string; verifierSha256: string } {
  const digest = (file: string) => sha256(readFileSync(path.join(root, file)));
  return {
    circuitSha256: digest('noir-projects/resolver_circuit/pinned/resolver_circuit.json'),
    vkSha256: digest('noir-projects/resolver_circuit/pinned/vk'),
    verifierSha256: digest('l1-contracts/src/pinned/PinnedResolverVerifier.sol'),
  };
}

export type NameCoreContracts = {
  sipaFactory: string;
  depositSIPA: string;
  registrationSIPA: string;
  updateMetadataSIPA: string;
  depositSubsidy: string | null;
  namePortal: string;
  registrationController: string;
  entryPoint: string;
  resolver: string;
  resolverVerifier: string;
  resolverTranscript: string;
};

// The contracts that belong to one bridge: they store its Portal, so a new bridge retires them.
const bridgeContracts = ['depositSIPA', 'registrationSIPA', 'updateMetadataSIPA', 'depositSubsidy'] as const;

export type NameCoreBody = Json & {
  owner: string;
  initialBeneficiary: string;
  portal: string;
  // The SIPAFactory's Etherplan generation. Raising it deploys a new factory for a new SIPA implementation.
  sipaFactoryGeneration: number;
  contracts: NameCoreContracts;
  calls: Json;
};

export function parseGeneration(value: unknown, name: string): number {
  if (value === undefined) return 0;
  requireValue(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0, `${name} must be a whole number`);
  return value;
}

export type NameCoreReceipt = UnitRecord<NameCoreBody>;

function parseContracts(value: unknown): NameCoreContracts {
  const c = record(value, 'name-core contracts');
  const at = (name: keyof NameCoreContracts) => stringField(c[name], `name-core ${name}`, address);
  return {
    sipaFactory: at('sipaFactory'),
    depositSIPA: at('depositSIPA'),
    registrationSIPA: at('registrationSIPA'),
    updateMetadataSIPA: at('updateMetadataSIPA'),
    depositSubsidy: c.depositSubsidy === null ? null : at('depositSubsidy'),
    namePortal: at('namePortal'),
    registrationController: at('registrationController'),
    entryPoint: at('entryPoint'),
    resolver: at('resolver'),
    resolverVerifier: at('resolverVerifier'),
    resolverTranscript: at('resolverTranscript'),
  };
}

// The replaceable name contracts and the current bridge's SIPAs. They are bound to their accounts: every contract
// here points at that NameRegistry. The bridge is not part of the anchor; a new bridge is a new revision that
// deploys that bridge's SIPAs and retires the previous ones. The controller's initial beneficiary is a constructor
// input that later bridges must not move, so it is fixed for the ID.
export const nameCoreUnit: UnitSpec<NameCoreBody> = {
  kind: 'nameCore',
  stages: ['deployed'],
  anchoredBy: ['accounts'],
  fixed: body => ({ initialBeneficiary: body.initialBeneficiary }),
  facts: ({ sourceCommit: _commit, plans: _plans, observed: _observed, ...facts }) => facts,
  parseBody: (r, { requires }) => {
    requireDependency(requires, 'accounts', 'accounts', 'identity');
    requireDependency(requires, 'bridge', 'bridge', 'identity');
    // A name-core published before the deposit subsidy took the executor as a constructor input has no channel.
    if (requires.channel) requireDependency(requires, 'channel', 'channel', 'identity');
    return {
      ...r,
      owner: stringField(r.owner, 'name-core owner', address),
      initialBeneficiary: stringField(r.initialBeneficiary, 'initial beneficiary', address),
      portal: stringField(r.portal, 'name-core Portal', address),
      sipaFactoryGeneration: parseGeneration(r.sipaFactoryGeneration, 'SIPAFactory generation'),
      contracts: parseContracts(r.contracts),
      calls: record(r.calls, 'recorded calls'),
    };
  },
};

export function readNameCore(store: Store, ref: unknown): NameCoreReceipt {
  return readRecord(store, nameCoreUnit, ref);
}

type Resolved = {
  accounts: AccountsReceipt;
  accountsRef: CatalogRef;
  bridge: BridgeReceipt;
  bridgeRef: CatalogRef;
  channel: ChannelReceipt;
  channelRef: CatalogRef;
  seed: BridgeSeed;
  chain: ChainIdentity;
  requires: Requires;
};

// The deposit subsidy pays only the sweeps that the channel's OperationExecutor relays, so a name-core binds a
// channel on its bridge's L2. The executor is a constructor input: a new channel is a new subsidy.
export function resolveNameCore(
  store: Store,
  accountsRef: CatalogRef,
  bridgeRef: CatalogRef,
  channelRef: CatalogRef,
): Resolved {
  const accounts = readAccounts(store, accountsRef);
  const bridge = readBridge(store, bridgeRef);
  const channel = readRecord(store, channelUnit, channelRef) as ChannelReceipt;
  const chain = environmentChain(store.environment);
  requireValue(
    accounts.l1ChainId === bridge.l1ChainId &&
      String(accounts.l1GenesisHash).toLowerCase() === bridge.l1GenesisHash.toLowerCase(),
    'accounts and bridge are on different L1 chains',
  );
  requireSameL2(channel, bridge, 'channel is on another L2 than the bridge');
  return {
    accounts,
    accountsRef,
    bridge,
    bridgeRef,
    channel,
    channelRef,
    seed: parseSeed(store.fetch(bridge.seed)),
    chain,
    requires: {
      accounts: dependency('identity', accountsRef, accounts),
      bridge: dependency('identity', bridgeRef, bridge),
      channel: dependency('identity', channelRef, channel),
    },
  };
}

function cast(rpc: string, at: string, signature: string, args: string[] = []): string {
  return liveCall(rpc, at, signature, args);
}

function requireEqual(actual: unknown, expected: unknown, name: string): void {
  requireValue(String(actual).toLowerCase() === String(expected).toLowerCase(), `${name} differs from pinned inputs`);
}

const portalNumbers = parseAbi([
  'function ROLLUP_VERSION() view returns (uint256)',
  'function FPC_FUNDING_CUT() view returns (uint256)',
]);

// The bridge facts name-core relies on, read live: the Portal, its token and funder, and the fee bounds.
async function bridgePreflight(resolved: Resolved, seedFees: NameCoreSeed, beneficiary: string): Promise<Json> {
  const { bridge, chain, seed } = resolved;
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const client = createPublicClient({ transport: http(rpc) });
  requireEqual(await client.getChainId(), bridge.l1ChainId, 'L1 chain ID');
  requireEqual(
    run('cast', ['block', '0', '--field', 'hash', '--rpc-url', rpc]).stdout.trim(),
    bridge.l1GenesisHash,
    'L1 genesis',
  );
  const portal = bridge.portal;
  requireEqual(liveCodeHash(portal, rpc), bridge.portalDeployment.codeHash, 'Portal code hash');
  for (const [signature, expected, name] of [
    ['UNDERLYING()(address)', seed.underlyingAddress, 'Portal underlying'],
    ['REGISTRY()(address)', chain.registryAddress, 'Portal Registry'],
    ['ROLLUP()(address)', bridge.rollup, 'Portal Rollup'],
    ['$l2Portal()(bytes32)', bridge.token, 'Portal L2 token'],
  ] as [string, unknown, string][])
    requireEqual(cast(rpc, portal, signature), expected, name);
  const portalNumber = (functionName: 'ROLLUP_VERSION' | 'FPC_FUNDING_CUT') =>
    client.readContract({ address: portal.toLowerCase() as Address, abi: portalNumbers, functionName });
  requireEqual(await portalNumber('ROLLUP_VERSION'), bridge.rollupVersion, 'Portal rollup version');
  requireEqual(await portalNumber('FPC_FUNDING_CUT'), seed.fpcFundingCut, 'Portal funding cut');
  requireValue(cast(rpc, portal, '$initialized()(bool)') === 'true', 'Portal is not initialized');
  // Registration fees are paid in the underlying; a funder that converts another token would strand them.
  requireEqual(cast(rpc, portal, 'FPC_FUNDER()(address)'), beneficiary, 'registration fee beneficiary');
  requireEqual(cast(rpc, beneficiary, 'inputToken()(address)'), seed.underlyingAddress, 'FPC funder input');
  requireEqual(liveCodeHash(seed.underlyingAddress, rpc), seed.underlyingCodeHash, 'underlying code hash');
  requireEqual(liveCodeHash(chain.registryAddress, rpc), chain.registryCodeHash, 'Aztec Registry code hash');
  requireEqual(
    cast(rpc, chain.registryAddress, 'getRollup(uint256)(address)', [bridge.rollupVersion]),
    bridge.rollup,
    'Registry rollup',
  );
  requireValue(
    BigInt(seedFees.registrationMin) - BigInt(seedFees.registrationFee) > BigInt(seed.fpcFundingCut),
    'registration minimum cannot fund Portal after fees',
  );
  requireValue(
    BigInt(seedFees.registrationMin) < BigInt(seed.globalLimit),
    'registration minimum exceeds Portal global limit',
  );
  const capSource = readFileSync(path.join(root, 'l1-contracts/src/generated/OxideConstants.gen.sol'), 'utf8');
  const cap = /TX_AMOUNT_CAP\s*=\s*(0x[a-fA-F0-9]+|[0-9]+)/.exec(capSource)?.[1];
  requireValue(
    cap && BigInt(seedFees.registrationMin) <= BigInt(cap),
    'registration minimum exceeds Portal transaction amount cap',
  );
  return {
    portalOwner: stringField(cast(rpc, portal, 'owner()(address)'), 'Portal owner', address),
    chainId: bridge.l1ChainId,
    genesisHash: bridge.l1GenesisHash,
  };
}

// prepare_name_core ACCOUNTS_REF BRIDGE_REF CHANNEL_REF BUCKET ENVIRONMENT NAME_CORE_ID OUTPUT_DIR
export async function prepareNameCore(args: string[]): Promise<void> {
  const [accountsFile, bridgeFile, channelFile, bucket, environment, id, directory, ...extra] = args;
  requireValue(
    accountsFile && bridgeFile && channelFile && bucket && environment && id && directory && extra.length === 0,
    'usage: prepare_name_core ACCOUNTS_REF BRIDGE_REF CHANNEL_REF BUCKET ENVIRONMENT NAME_CORE_ID OUTPUT_DIR',
  );
  parseUnitId('nameCore', id);
  const store = s3Store(bucket, environment);
  const accountsRef = parseRevisionRef(parseJson(readFileSync(accountsFile), accountsFile), environment, 'accounts').ref;
  const bridgeRef = parseRevisionRef(parseJson(readFileSync(bridgeFile), bridgeFile), environment, 'bridge').ref;
  const channelRef = parseRevisionRef(parseJson(readFileSync(channelFile), channelFile), environment, 'channel').ref;
  const resolved = resolveNameCore(store, accountsRef, bridgeRef, channelRef);
  const { accounts, bridge, channel, seed, chain } = resolved;
  const owner = nameOwner(environment);
  requireValue(owner.toLowerCase() === accounts.owner.toLowerCase(), 'NAME_OWNER is not the accounts owner');
  const fees = readNameCoreSeed(environment, id);
  const current = readCurrent(store, nameCoreUnit, id);
  // The first bridge's FPC funder becomes the controller's initial beneficiary and stays it.
  const initialBeneficiary = current?.record.initialBeneficiary ?? bridge.fpcFunder;
  requireAnchor(nameCoreUnit, current, { initialBeneficiary } as NameCoreBody, resolved.requires);
  const document = parseSeedDocument(parseJson(readFileSync(seedFile(environment, bridge.id)), 'bridge seed'));
  requireValue(
    deploymentSeedSha256(document) === bridge.seed.sha256,
    'checked-in bridge seed differs from the bridge receipt',
  );
  const observed = await bridgePreflight(resolved, fees.seed, bridge.fpcFunder);
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const deposits = document.policies.deposits;
  writeFileSync(
    path.join(directory, 'name-core.ethpvars'),
    ethpvars({
      chainId: bridge.l1ChainId,
      owner,
      nameRegistryAddress: accounts.contracts.nameRegistry,
      nameRegistryCodeHash: liveCodeHash(accounts.contracts.nameRegistry, rpc),
      accountFactoryAddress: accounts.contracts.accountFactory,
      accountFactoryCodeHash: liveCodeHash(accounts.contracts.accountFactory, rpc),
      underlyingAddress: seed.underlyingAddress,
      underlyingCodeHash: seed.underlyingCodeHash,
      aztecRegistryAddress: chain.registryAddress,
      aztecRegistryCodeHash: chain.registryCodeHash,
      portalAddress: bridge.portal,
      portalCodeHash: bridge.portalDeployment.codeHash,
      rollupVersion: bridge.rollupVersion,
      sipaFactoryGeneration: current?.record.sipaFactoryGeneration ?? 0,
      depositFee: fees.seed.depositFee,
      registrationMin: fees.seed.registrationMin,
      registrationFee: fees.seed.registrationFee,
      registrationDepositFee: fees.seed.registrationDepositFee,
      metadataUpdateFee: fees.seed.metadataUpdateFee,
      initialBeneficiary,
      addBridgeBeneficiary: bridge.fpcFunder.toLowerCase() !== initialBeneficiary.toLowerCase(),
      ...(bridge.fpcFunder.toLowerCase() !== initialBeneficiary.toLowerCase()
        ? { bridgeBeneficiary: bridge.fpcFunder }
        : {}),
      depositSubsidyEnabled: seed.withdrawalSubsidyEnabled,
      ...(seed.withdrawalSubsidyEnabled
        ? {
            depositPriceFeedAddress: seed.withdrawalPriceFeedAddress,
            depositPriceFeedCodeHash: seed.withdrawalPriceFeedCodeHash,
            operationExecutorAddress: channel.executor.address,
            operationExecutorCodeHash: channel.executor.codeHash,
            depositTargetRelayerProfit: deposits.targetRelayerProfit,
            depositMaxSubsidyPerOperation: deposits.maxSubsidyPerOperation,
            depositMinCreditedAmount: deposits.minCreditedAmount,
          }
        : {}),
    }),
    { mode: 0o600 },
  );
  // The values the repoint calls left at the last publish; a repoint must start from them.
  writeJson(path.join(directory, 'name-core-calls.json'), current?.record.calls ?? {});
  // The factory generation and what it blessed for which Portal; a bless slot taken by one of these needs a new
  // generation.
  writeJson(path.join(directory, 'name-core-factory.json'), {
    generation: current?.record.sipaFactoryGeneration ?? 0,
    portal: current?.record.portal ?? null,
    blessed: current
      ? Object.fromEntries(Object.entries(blessCalls).map(([call, name]) => [call, current.record.contracts[name]]))
      : {},
  });
  writeJson(path.join(directory, 'name-core-selection.json'), {
    accounts: accountsRef,
    bridge: bridgeRef,
    channel: channelRef,
    requires: resolved.requires,
    owner,
    initialBeneficiary,
    seed: fees.seed,
    seedSha256: fees.sha256,
    resolverPin: resolverPins(),
    sipaFactoryGeneration: current?.record.sipaFactoryGeneration ?? 0,
    sourceCommit: cleanCommit(),
    previous: current?.ref ?? null,
    observed,
  });
  console.log(
    JSON.stringify(
      { workspace: `${environment}__${id}`, accounts: accountsRef, bridge: bridgeRef, channel: channelRef },
      null,
      2,
    ),
  );
}

const depositConfigAbi = parseAbi(['function $depositConfig() view returns (uint256, uint256, uint256)']);

// publish_name_core OUTPUT_DIR BUCKET ENVIRONMENT NAME_CORE_ID
export async function publishNameCore(args: string[]): Promise<void> {
  const [directory, bucket, environment, id, ...extra] = args;
  requireValue(
    directory && bucket && environment && id && extra.length === 0,
    'usage: publish_name_core OUTPUT_DIR BUCKET ENVIRONMENT NAME_CORE_ID',
  );
  const selection = readJson(path.join(directory, 'name-core-selection.json'), 'name-core selection');
  const sourceCommit = stringField(selection.sourceCommit, 'source commit', /^[a-f0-9]{40}$/);
  requireValue(cleanCommit() === sourceCommit, 'published source revision differs from prepared checkout');
  const store = s3Store(bucket, environment);
  const resolved = resolveNameCore(
    store,
    parseRevisionRef(selection.accounts, environment, 'accounts').ref,
    parseRevisionRef(selection.bridge, environment, 'bridge').ref,
    parseRevisionRef(selection.channel, environment, 'channel').ref,
  );
  const fees = readNameCoreSeed(environment, id);
  requireValue(
    fees.sha256 === selection.seedSha256 && JSON.stringify(resolverPins()) === JSON.stringify(selection.resolverPin),
    'name-core seed or resolver pins changed since preparation',
  );
  const current = readCurrent(store, nameCoreUnit, id);
  const expected = selection.previous === null ? null : parseRevisionRef(selection.previous, environment, 'nameCore').ref;
  requireValue(sameRef(current?.ref, expected), 'name-core current receipt changed since preparation');
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const release = releaseAddresses('name-core', `${environment}__${id}`, rpc);
  requireValue(release.chainId === resolved.bridge.l1ChainId, 'name-core state is on another chain than its bridge');
  const portal = resolved.bridge.portal;
  const registry = resolved.accounts.contracts.nameRegistry;
  const controller = contractAddress(release, 'registrationController');
  const contracts: NameCoreContracts = {
    sipaFactory: contractAddress(release, 'sipaFactory'),
    depositSIPA: contractAddress(release, 'depositSIPA'),
    registrationSIPA: contractAddress(release, 'registrationSIPA'),
    updateMetadataSIPA: contractAddress(release, 'updateMetadataSIPA'),
    depositSubsidy: release.addresses['contract:depositSubsidy'] ? contractAddress(release, 'depositSubsidy') : null,
    namePortal: contractAddress(release, 'namePortal'),
    registrationController: controller,
    // A compile-time constant of RegistrationController, not a deployment output.
    entryPoint: stringField(cast(rpc, controller, 'ENTRY_POINT()(address)'), 'EntryPoint', address),
    resolver: contractAddress(release, 'resolver'),
    resolverVerifier: contractAddress(release, 'resolverVerifier'),
    resolverTranscript: contractAddress(release, 'resolverTranscript'),
  };
  const linked = (actual: string, expectedValue: string, what: string) =>
    requireValue(actual.toLowerCase() === expectedValue.toLowerCase(), `${what} does not match the deployed contracts`);
  linked(cast(rpc, registry, 'registrationController()(address)'), controller, 'NameRegistry controller');
  linked(cast(rpc, registry, 'resolver()(address)'), contracts.resolver, 'NameRegistry resolver');
  linked(cast(rpc, controller, 'NAME_PORTAL()(address)'), contracts.namePortal, 'NamePortal');
  linked(cast(rpc, controller, 'SIPA_FACTORY()(address)'), contracts.sipaFactory, 'controller factory');
  requireValue(
    cast(rpc, controller, 'isBeneficiary(address)(bool)', [resolved.bridge.fpcFunder]) === 'true',
    "the bridge's FPC funder is not a registration beneficiary",
  );
  for (const [intent, implementation] of [
    ['1', contracts.depositSIPA],
    ['2', contracts.registrationSIPA],
    ['3', contracts.updateMetadataSIPA],
  ] as const)
    linked(
      cast(rpc, contracts.sipaFactory, 'implementationFor(address,uint8)(address)', [portal, intent]),
      implementation,
      `intent ${intent} blessing`,
    );
  linked(cast(rpc, contracts.resolver, 'NAME_REGISTRY()(address)'), registry, 'Resolver registry');
  linked(cast(rpc, contracts.resolver, 'SIPA_FACTORY()(address)'), contracts.sipaFactory, 'Resolver factory');
  linked(cast(rpc, contracts.resolver, 'VERIFIER()(address)'), contracts.resolverVerifier, 'Resolver verifier');
  const calls: Json = { setRegistrationController: controller.toLowerCase(), setResolver: contracts.resolver.toLowerCase() };
  if (contracts.depositSubsidy) {
    linked(cast(rpc, contracts.depositSubsidy, 'PORTAL()(address)'), portal, 'deposit subsidy Portal');
    linked(cast(rpc, contracts.depositSubsidy, 'SIPA_FACTORY()(address)'), contracts.sipaFactory, 'deposit subsidy factory');
    linked(cast(rpc, contracts.depositSubsidy, 'EXECUTOR()(address)'), resolved.channel.executor.address, 'deposit subsidy executor');
    const config = await createPublicClient({ transport: http(rpc) }).readContract({
      address: contracts.depositSubsidy.toLowerCase() as Address,
      abi: depositConfigAbi,
      functionName: '$depositConfig',
    });
    calls.setDepositConfig = config.map(value => value.toString());
  }
  const previous = current?.record;
  // The generation the applied plan used: the one names_plan_inputs raised, or the prepared one.
  const inputs = path.join(directory, 'name-core-previous.ethpvars.json');
  const sipaFactoryGeneration = parseGeneration(
    (existsSync(inputs) ? readJson(inputs, 'name-core plan inputs').sipaFactoryGeneration : undefined) ??
      selection.sipaFactoryGeneration,
    'SIPAFactory generation',
  );
  requireValue(
    sipaFactoryGeneration === (previous?.sipaFactoryGeneration ?? 0) ||
      contracts.sipaFactory.toLowerCase() !== previous?.contracts.sipaFactory.toLowerCase(),
    'the SIPAFactory generation moved but the factory did not',
  );
  // A new bridge retires the previous bridge's SIPAs and subsidy. They stay blessed for that Portal.
  const retired = [
    ...((previous?.retired as Json[] | undefined) ?? []),
    ...(previous && previous.portal.toLowerCase() !== portal.toLowerCase()
      ? [
          {
            revision: current!.ref,
            portal: previous.portal,
            ...Object.fromEntries(bridgeContracts.map(name => [name, previous.contracts[name]])),
          },
        ]
      : []),
  ];
  const plans = Object.fromEntries(
    ['name-core'].map(stage => {
      const ref = parseCatalogRef(
        readJson(path.join(directory, 'plans', `${stage}-plan-ref.json`), `${stage} plan reference`),
        environment,
        `${unitDirectory('nameCore', id)}/plans/${stage}/`,
      );
      fetchCatalogBytes(bucket, ref);
      return [stage, ref];
    }),
  );
  const receipt = {
    stage: 'deployed',
    requires: resolved.requires,
    sourceCommit,
    owner: stringField(selection.owner, 'owner', address),
    initialBeneficiary: stringField(selection.initialBeneficiary, 'initial beneficiary', address),
    seed: fees.seed,
    seedSha256: fees.sha256,
    resolverPin: resolverPins(),
    portal,
    sipaFactoryGeneration,
    contracts,
    calls,
    retired,
    replaced: replacedContracts(previous?.contracts, Object.fromEntries(
      Object.entries(contracts).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    )),
    plans,
    observed: record(selection.observed, 'preflight observations'),
  };
  const { ref, record: published } = publishRevision(store, nameCoreUnit, id, receipt, { expected });
  writeJson(path.join(directory, 'name-core-output.json'), published);
  console.log(JSON.stringify(ref, null, 2));
}

// The accounts a name-core revision is bound to, which must still have the identity it recorded.
export function nameCoreAccounts(store: Store, nameCore: NameCoreReceipt): AccountsReceipt {
  return readRequired(store, accountsUnit, nameCore.requires, 'accounts');
}

