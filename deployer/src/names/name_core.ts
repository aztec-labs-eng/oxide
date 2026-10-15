import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { address, bytes32, cleanCommit, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';
import { environmentChain, environmentName } from '../lib/environment.js';
import { fetchCatalogBytes, parseCatalogRef, sha256 } from '../lib/s3_catalog_store.js';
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

// The name-core seed: the registration fee token and the registration terms, which the controller takes as
// constructor inputs. Sweep fees are per token, so the forwarding table holds them.
export type NameCoreSeed = {
  feeTokenAddress: string;
  feeTokenCodeHash: string;
  registrationMin: string;
  registrationFee: string;
};

const seedFields = ['feeTokenAddress', 'feeTokenCodeHash', 'registrationMin', 'registrationFee'];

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
    Object.keys(d).every(key => seedFields.includes(key)) && seedFields.every(key => key in d),
    'name-core seed deployment has missing or unexpected fields',
  );
  const seed: NameCoreSeed = {
    feeTokenAddress: stringField(d.feeTokenAddress, 'fee token', address).toLowerCase(),
    feeTokenCodeHash: stringField(d.feeTokenCodeHash, 'fee token code hash', bytes32).toLowerCase(),
    registrationMin: positive(d.registrationMin, 'registration minimum'),
    registrationFee: positive(d.registrationFee, 'registration fee'),
  };
  // A registration deposits its minimum less the registration fee into the Portal, so that amount must be positive.
  requireValue(
    BigInt(seed.registrationMin) > BigInt(seed.registrationFee),
    'registration minimum does not deposit an amount into the Portal after fees',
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
  namePortal: string;
  registrationController: string;
  entryPoint: string;
  resolver: string;
  resolverVerifier: string;
  resolverTranscript: string;
};

// The SIPA implementations. A new one repoints its intent; the factory keeps blessing the earlier one.
const implementations = ['depositSIPA', 'registrationSIPA', 'updateMetadataSIPA'] as const;

export type NameCoreBody = Json & {
  owner: string;
  initialBeneficiary: string;
  // The SIPAFactory's Etherplan generation. Raising it deploys a new factory, for a change to the factory's own code.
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
    namePortal: at('namePortal'),
    registrationController: at('registrationController'),
    entryPoint: at('entryPoint'),
    resolver: at('resolver'),
    resolverVerifier: at('resolverVerifier'),
    resolverTranscript: at('resolverTranscript'),
  };
}

// The replaceable name contracts and the SIPA implementations. They are bound to their accounts: every contract here
// points at that NameRegistry. No bridge is part of them: the SIPAs route through a forwarding table, which names the
// bridges. The controller's initial beneficiary is a constructor input, so it is fixed for the ID. Revisions from
// before the forwarding table also require the bridge their SIPAs served; they still parse.
export const nameCoreUnit: UnitSpec<NameCoreBody> = {
  kind: 'nameCore',
  stages: ['deployed'],
  anchoredBy: ['accounts'],
  fixed: body => ({ initialBeneficiary: body.initialBeneficiary }),
  facts: ({ sourceCommit: _commit, plans: _plans, observed: _observed, ...facts }) => facts,
  parseBody: (r, { requires }) => {
    requireDependency(requires, 'accounts', 'accounts', 'identity');
    if (requires.bridge) requireDependency(requires, 'bridge', 'bridge', 'identity');
    return {
      ...r,
      owner: stringField(r.owner, 'name-core owner', address),
      initialBeneficiary: stringField(r.initialBeneficiary, 'initial beneficiary', address),
      sipaFactoryGeneration: parseGeneration(r.sipaFactoryGeneration, 'SIPAFactory generation'),
      contracts: parseContracts(r.contracts),
      calls: record(r.calls, 'recorded calls'),
    };
  },
};

export function readNameCore(store: Store, ref: unknown): NameCoreReceipt {
  return readRecord(store, nameCoreUnit, ref);
}

function cast(rpc: string, at: string, signature: string, args: string[] = []): string {
  return liveCall(rpc, at, signature, args);
}

function requireEqual(actual: unknown, expected: unknown, name: string): void {
  requireValue(String(actual).toLowerCase() === String(expected).toLowerCase(), `${name} differs from pinned inputs`);
}

// The chain facts name-core relies on, read live: the accounts' L1, the fee token and the Aztec Registry.
function preflight(accounts: AccountsReceipt, seed: NameCoreSeed, environment: string): Json {
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const chain = environmentChain(environment);
  requireEqual(run('cast', ['chain-id', '--rpc-url', rpc]).stdout.trim(), accounts.l1ChainId, 'L1 chain ID');
  requireEqual(
    run('cast', ['block', '0', '--field', 'hash', '--rpc-url', rpc]).stdout.trim(),
    accounts.l1GenesisHash,
    'L1 genesis',
  );
  requireEqual(liveCodeHash(seed.feeTokenAddress, rpc), seed.feeTokenCodeHash, 'fee token code hash');
  requireEqual(liveCodeHash(chain.registryAddress, rpc), chain.registryCodeHash, 'Aztec Registry code hash');
  return { chainId: accounts.l1ChainId, genesisHash: accounts.l1GenesisHash };
}

// prepare_name_core ACCOUNTS_REF BUCKET ENVIRONMENT NAME_CORE_ID OUTPUT_DIR
export function prepareNameCore(args: string[]): void {
  const [accountsFile, bucket, environment, id, directory, ...extra] = args;
  requireValue(
    accountsFile && bucket && environment && id && directory && extra.length === 0,
    'usage: prepare_name_core ACCOUNTS_REF BUCKET ENVIRONMENT NAME_CORE_ID OUTPUT_DIR',
  );
  parseUnitId('nameCore', id);
  const store = s3Store(bucket, environment);
  const accountsRef = parseRevisionRef(parseJson(readFileSync(accountsFile), accountsFile), environment, 'accounts').ref;
  const accounts = readAccounts(store, accountsRef);
  const requires: Requires = { accounts: dependency('identity', accountsRef, accounts) };
  const owner = nameOwner(environment);
  requireValue(owner.toLowerCase() === accounts.owner.toLowerCase(), 'NAME_OWNER is not the accounts owner');
  const seed = readNameCoreSeed(environment, id);
  const current = readCurrent(store, nameCoreUnit, id);
  // The owner is the first registration beneficiary; the forwarding table adds the fee token's FPC funder.
  const initialBeneficiary = current?.record.initialBeneficiary ?? owner;
  requireAnchor(nameCoreUnit, current, { initialBeneficiary } as NameCoreBody, requires);
  const observed = preflight(accounts, seed.seed, environment);
  const chain = environmentChain(environment);
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const sipaFactoryGeneration = current?.record.sipaFactoryGeneration ?? 0;
  writeFileSync(
    path.join(directory, 'name-core.ethpvars'),
    ethpvars({
      chainId: accounts.l1ChainId,
      owner,
      nameRegistryAddress: accounts.contracts.nameRegistry,
      nameRegistryCodeHash: liveCodeHash(accounts.contracts.nameRegistry, rpc),
      accountFactoryAddress: accounts.contracts.accountFactory,
      accountFactoryCodeHash: liveCodeHash(accounts.contracts.accountFactory, rpc),
      feeTokenAddress: seed.seed.feeTokenAddress,
      feeTokenCodeHash: seed.seed.feeTokenCodeHash,
      aztecRegistryAddress: chain.registryAddress,
      aztecRegistryCodeHash: chain.registryCodeHash,
      sipaFactoryGeneration,
      registrationMin: seed.seed.registrationMin,
      registrationFee: seed.seed.registrationFee,
      initialBeneficiary,
    }),
    { mode: 0o600 },
  );
  // The values the repoint calls left at the last publish; a repoint must start from them.
  writeJson(path.join(directory, 'name-core-calls.json'), current?.record.calls ?? {});
  writeJson(path.join(directory, 'name-core-selection.json'), {
    accounts: accountsRef,
    requires,
    owner,
    initialBeneficiary,
    seed: seed.seed,
    seedSha256: seed.sha256,
    resolverPin: resolverPins(),
    sipaFactoryGeneration,
    sourceCommit: cleanCommit(),
    previous: current?.ref ?? null,
    observed,
  });
  console.log(JSON.stringify({ workspace: `${environment}__${id}`, accounts: accountsRef }, null, 2));
}

// publish_name_core OUTPUT_DIR BUCKET ENVIRONMENT NAME_CORE_ID
export function publishNameCore(args: string[]): void {
  const [directory, bucket, environment, id, ...extra] = args;
  requireValue(
    directory && bucket && environment && id && extra.length === 0,
    'usage: publish_name_core OUTPUT_DIR BUCKET ENVIRONMENT NAME_CORE_ID',
  );
  const selection = readJson(path.join(directory, 'name-core-selection.json'), 'name-core selection');
  const sourceCommit = stringField(selection.sourceCommit, 'source commit', /^[a-f0-9]{40}$/);
  requireValue(cleanCommit() === sourceCommit, 'published source revision differs from prepared checkout');
  const store = s3Store(bucket, environment);
  const accountsRef = parseRevisionRef(selection.accounts, environment, 'accounts').ref;
  const accounts = readAccounts(store, accountsRef);
  const seed = readNameCoreSeed(environment, id);
  requireValue(
    seed.sha256 === selection.seedSha256 && JSON.stringify(resolverPins()) === JSON.stringify(selection.resolverPin),
    'name-core seed or resolver pins changed since preparation',
  );
  const current = readCurrent(store, nameCoreUnit, id);
  const expected = selection.previous === null ? null : parseRevisionRef(selection.previous, environment, 'nameCore').ref;
  requireValue(sameRef(current?.ref, expected), 'name-core current receipt changed since preparation');
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const release = releaseAddresses('name-core', `${environment}__${id}`, rpc);
  requireValue(release.chainId === accounts.l1ChainId, 'name-core state is on another chain than its accounts');
  const registry = accounts.contracts.nameRegistry;
  const controller = contractAddress(release, 'registrationController');
  const contracts: NameCoreContracts = {
    sipaFactory: contractAddress(release, 'sipaFactory'),
    depositSIPA: contractAddress(release, 'depositSIPA'),
    registrationSIPA: contractAddress(release, 'registrationSIPA'),
    updateMetadataSIPA: contractAddress(release, 'updateMetadataSIPA'),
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
  linked(cast(rpc, controller, 'FEE_TOKEN()(address)'), seed.seed.feeTokenAddress, 'controller fee token');
  for (const [intent, name] of implementations.map((name, index) => [String(index + 1), name] as const))
    linked(
      cast(rpc, contracts.sipaFactory, 'implementationFor(uint8)(address)', [intent]),
      contracts[name],
      `intent ${intent} blessing`,
    );
  linked(cast(rpc, contracts.resolver, 'NAME_REGISTRY()(address)'), registry, 'Resolver registry');
  linked(cast(rpc, contracts.resolver, 'SIPA_FACTORY()(address)'), contracts.sipaFactory, 'Resolver factory');
  linked(cast(rpc, contracts.resolver, 'VERIFIER()(address)'), contracts.resolverVerifier, 'Resolver verifier');
  const calls: Json = {
    setRegistrationController: controller.toLowerCase(),
    setResolver: contracts.resolver.toLowerCase(),
    blessDepositSIPA: contracts.depositSIPA.toLowerCase(),
    blessRegistrationSIPA: contracts.registrationSIPA.toLowerCase(),
    blessUpdateMetadataSIPA: contracts.updateMetadataSIPA.toLowerCase(),
  };
  const previous = current?.record;
  const sipaFactoryGeneration = parseGeneration(selection.sipaFactoryGeneration, 'SIPAFactory generation');
  // A new implementation retires the one it replaces. The factory keeps blessing it, so its SIPAs still sweep.
  const moved = previous && implementations.some(name => previous.contracts[name].toLowerCase() !== contracts[name].toLowerCase());
  const retired = [
    ...((previous?.retired as Json[] | undefined) ?? []),
    ...(moved
      ? [{ revision: current!.ref, ...Object.fromEntries(implementations.map(name => [name, previous.contracts[name]])) }]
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
    requires: { accounts: dependency('identity', accountsRef, accounts) },
    sourceCommit,
    owner: stringField(selection.owner, 'owner', address),
    initialBeneficiary: stringField(selection.initialBeneficiary, 'initial beneficiary', address),
    seed: seed.seed,
    seedSha256: seed.sha256,
    resolverPin: resolverPins(),
    sipaFactoryGeneration,
    contracts,
    calls,
    retired,
    replaced: replacedContracts(
      previous?.contracts,
      Object.fromEntries(Object.entries(contracts).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
    ),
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

// The name-core seed a revision recorded.
export function nameCoreSeed(nameCore: NameCoreReceipt): NameCoreSeed {
  return parseNameCoreSeedDocument({ deployment: nameCore.seed });
}

