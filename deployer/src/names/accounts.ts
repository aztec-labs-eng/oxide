import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  address,
  bytes32,
  cleanCommit,
  output,
  parseJson,
  record,
  requireValue,
  root,
  stringField,
} from '../lib/commands.js';
import { accountsAdoptionAllowed, environmentChain, environmentName } from '../lib/environment.js';
import { type CatalogRef, fetchCatalogBytes, parseCatalogRef, sha256 } from '../lib/s3_catalog_store.js';
import { etherplanMixer, parseUnitId } from '../lib/unit_id.js';
import {
  type Store,
  type UnitRecord,
  type UnitSpec,
  parseRevisionRef,
  publishRevision,
  readCurrent,
  readRecord,
  requireAnchor,
  s3Store,
  sameRef,
  unitDirectory,
} from '../lib/unit_record.js';
import { type AdoptedAccountFactory, computeAccountFactoryPins } from '../resolver/account_factory_pins.js';
import {
  contractAddress,
  domainOwner as domainOwnerSetting,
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

export type AccountsContracts = {
  nameRegistry: string;
  accountMetadataRegistry: string;
  accountFactory: string;
  accountImplementation: string;
};
// The name contracts of an earlier pipeline, which a new name-core takes the NameRegistry over from.
export type LegacyNameCore = { registrationController: string; resolver: string };
// What an adopted accounts revision records about its seed. The legacy resolver operator is the operator that the
// earlier users' records name; a resolver operator with that address replaces its entry on its first revision.
export type AccountsAdopted = {
  source: string;
  seedSha256: string;
  legacyNameCore: LegacyNameCore;
  legacyResolverOperator?: string;
};
export type AccountsBody = Json & {
  owner: string;
  domainOwner: string;
  contracts: AccountsContracts;
  adopted?: AccountsAdopted;
};
export type AccountsReceipt = UnitRecord<AccountsBody>;

type AdoptedContract = { address: string; codeHash: string };
// An accounts seed adopts the three accounts contracts that an earlier pipeline deployed, in place of deploying them.
export type AccountsAdoption = {
  source: string;
  domainOwner: string;
  nameRegistry: AdoptedContract;
  accountMetadataRegistry: AdoptedContract;
  accountFactory: AdoptedContract;
  accountImplementationCodeHash: string;
  legacyNameCore: LegacyNameCore;
  legacyResolverOperator?: string;
};

const adoptionFields = [
  'source',
  'domainOwner',
  'nameRegistry',
  'accountMetadataRegistry',
  'accountFactory',
  'accountImplementationCodeHash',
  'legacyNameCore',
];

function exactFields(value: Json, fields: string[], what: string, optional: string[] = []): void {
  requireValue(
    Object.keys(value).every(key => fields.includes(key) || optional.includes(key)) &&
      fields.every(key => key in value),
    `${what} has missing or unexpected fields`,
  );
}

function adoptedContract(value: unknown, what: string): AdoptedContract {
  const c = record(value, what);
  exactFields(c, ['address', 'codeHash'], what);
  return {
    address: stringField(c.address, `${what} address`, address).toLowerCase(),
    codeHash: stringField(c.codeHash, `${what} code hash`, bytes32).toLowerCase(),
  };
}

function legacyNameCore(value: unknown, what: string): LegacyNameCore {
  const c = record(value, what);
  exactFields(c, ['registrationController', 'resolver'], what);
  return {
    registrationController: stringField(c.registrationController, `${what} controller`, address).toLowerCase(),
    resolver: stringField(c.resolver, `${what} resolver`, address).toLowerCase(),
  };
}

export function parseAccountsSeedDocument(value: unknown): AccountsAdoption {
  const document = record(value, 'accounts seed');
  requireValue(Object.keys(document).length === 1 && 'adopt' in document, 'accounts seed must contain only adopt');
  const a = record(document.adopt, 'accounts seed adopt');
  exactFields(a, adoptionFields, 'accounts seed adopt', ['legacyResolverOperator']);
  const adoption: AccountsAdoption = {
    source: stringField(a.source, 'adoption source', /^\S.{0,199}$/),
    domainOwner: stringField(a.domainOwner, 'adopted domain owner', address).toLowerCase(),
    nameRegistry: adoptedContract(a.nameRegistry, 'adopted NameRegistry'),
    accountMetadataRegistry: adoptedContract(a.accountMetadataRegistry, 'adopted AccountMetadataRegistry'),
    accountFactory: adoptedContract(a.accountFactory, 'adopted account factory'),
    accountImplementationCodeHash: stringField(
      a.accountImplementationCodeHash,
      'adopted account implementation code hash',
      bytes32,
    ).toLowerCase(),
    legacyNameCore: legacyNameCore(a.legacyNameCore, 'adopted legacy name-core'),
    ...(a.legacyResolverOperator === undefined
      ? {}
      : {
          legacyResolverOperator: stringField(
            a.legacyResolverOperator,
            'adopted legacy resolver operator',
            address,
          ).toLowerCase(),
        }),
  };
  const addresses = [adoption.nameRegistry, adoption.accountMetadataRegistry, adoption.accountFactory].map(
    c => c.address,
  );
  requireValue(new Set(addresses).size === addresses.length, 'adopted accounts contracts share an address');
  return adoption;
}

// The checked-in accounts seed of an ID, if it has one. Only an environment whose profile allows adoption may have one.
export function readAccountsSeed(
  environment: string,
  id: string,
): { adoption: AccountsAdoption; sha256: string } | undefined {
  stringField(environment, 'environment', environmentName);
  parseUnitId('accounts', id);
  const file = path.join(root, 'environments/deployments/seeds', environment, 'accounts', `${id}.json`);
  if (!existsSync(file)) return undefined;
  requireValue(
    accountsAdoptionAllowed(environment),
    `${file} adopts accounts contracts, but the ${environment} profile does not set allowAccountsAdoption`,
  );
  const bytes = readFileSync(file);
  return { adoption: parseAccountsSeedDocument(parseJson(bytes, 'accounts seed')), sha256: sha256(bytes) };
}

function parseAdopted(value: unknown): AccountsAdopted | undefined {
  if (value === undefined) return undefined;
  const a = record(value, 'accounts adopted');
  exactFields(a, ['source', 'seedSha256', 'legacyNameCore'], 'accounts adopted', ['legacyResolverOperator']);
  return {
    source: stringField(a.source, 'adoption source'),
    seedSha256: stringField(a.seedSha256, 'adoption seed SHA-256', /^[a-f0-9]{64}$/),
    legacyNameCore: legacyNameCore(a.legacyNameCore, 'adopted legacy name-core'),
    ...(a.legacyResolverOperator === undefined
      ? {}
      : {
          legacyResolverOperator: stringField(
            a.legacyResolverOperator,
            'adopted legacy resolver operator',
            address,
          ).toLowerCase(),
        }),
  };
}

function parseContracts(value: unknown): AccountsContracts {
  const c = record(value, 'accounts contracts');
  return {
    nameRegistry: stringField(c.nameRegistry, 'NameRegistry', address),
    accountMetadataRegistry: stringField(c.accountMetadataRegistry, 'AccountMetadataRegistry', address),
    accountFactory: stringField(c.accountFactory, 'account factory', address),
    accountImplementation: stringField(c.accountImplementation, 'account implementation', address),
  };
}

// The permanent name contracts. Their owner is a NameRegistry constructor input, so it is fixed for the ID.
export const accountsUnit: UnitSpec<AccountsBody> = {
  kind: 'accounts',
  stages: ['deployed'],
  anchoredBy: [],
  fixed: body => ({ owner: body.owner, domainOwner: body.domainOwner }),
  facts: ({ sourceCommit: _commit, plans: _plans, ...facts }) => facts,
  parseBody: r => ({
    ...r,
    owner: stringField(r.owner, 'accounts owner', address),
    domainOwner: stringField(r.domainOwner, 'accounts domain owner', address),
    contracts: parseContracts(r.contracts),
    ...(r.adopted === undefined ? {} : { adopted: parseAdopted(r.adopted) }),
  }),
};

export function readAccounts(store: Store, ref: unknown): AccountsReceipt {
  return readRecord(store, accountsUnit, ref);
}

// prepare_accounts BUCKET ENVIRONMENT ACCOUNTS_ID OUTPUT_DIR
export async function prepareAccounts(args: string[]): Promise<void> {
  const [bucket, environment, id, directory, ...extra] = args;
  requireValue(
    bucket && environment && id && directory && extra.length === 0,
    'usage: prepare_accounts BUCKET ENVIRONMENT ACCOUNTS_ID OUTPUT_DIR',
  );
  parseUnitId('accounts', id);
  const store = s3Store(bucket, environment);
  const owner = nameOwner(environment);
  const seed = readAccountsSeed(environment, id);
  const adoption = seed?.adoption;
  // The domain owner signs name claims and registration terms with the DOMAIN_OWNER keystore. Adopted contracts keep
  // the domain owner that the earlier pipeline set, so the environment must hold that key.
  const domainOwner = domainOwnerSetting(environment);
  requireValue(
    !adoption || adoption.domainOwner === domainOwner.toLowerCase(),
    `DOMAIN_OWNER is not the domain owner ${adoption?.domainOwner} of the adopted NameRegistry`,
  );
  const current = readCurrent(store, accountsUnit, id);
  requireAnchor(accountsUnit, current, { owner, domainOwner } as AccountsBody, {});
  const chainId = environmentChain(environment).chainId;
  const pins = adoption
    ? ({
        chainId,
        adopted: true,
        factory: adoption.accountFactory.address,
        accountFactoryCodeHash: adoption.accountFactory.codeHash,
        accountImplementationCodeHash: adoption.accountImplementationCodeHash,
      } satisfies AdoptedAccountFactory)
    : await computeAccountFactoryPins(chainId, etherplanMixer(environment, 'accounts', id));
  writeJson(path.join(directory, 'account-factory-pins.json'), pins);
  writeJson(path.join(directory, 'accounts-selection.json'), {
    owner,
    domainOwner,
    adoption: seed ? { seedSha256: seed.sha256 } : null,
    sourceCommit: cleanCommit(),
    previous: current?.ref ?? null,
  });
  // The registry the NameRegistry points at now; a new registry repoints it from there.
  writeJson(
    path.join(directory, 'accounts-calls.json'),
    current ? { setAccountMetadataRegistry: current.record.contracts.accountMetadataRegistry.toLowerCase() } : {},
  );
  writeFileSync(
    path.join(directory, 'accounts.ethpvars'),
    ethpvars({
      chainId,
      owner,
      domainOwner,
      accountFactoryCodeHash: pins.accountFactoryCodeHash,
      accountImplementationCodeHash: pins.accountImplementationCodeHash,
      ...(adoption && {
        existingNameRegistry: adoption.nameRegistry.address,
        existingNameRegistryCodeHash: adoption.nameRegistry.codeHash,
        existingAccountMetadataRegistry: adoption.accountMetadataRegistry.address,
        existingAccountMetadataRegistryCodeHash: adoption.accountMetadataRegistry.codeHash,
        existingAccountFactory: adoption.accountFactory.address,
      }),
    }),
    { mode: 0o600 },
  );
  console.log(JSON.stringify({ workspace: `${environment}__${id}`, owner, adopted: Boolean(adoption) }, null, 2));
}

// publish_accounts OUTPUT_DIR BUCKET ENVIRONMENT ACCOUNTS_ID
export function publishAccounts(args: string[]): void {
  const [directory, bucket, environment, id, ...extra] = args;
  requireValue(
    directory && bucket && environment && id && extra.length === 0,
    'usage: publish_accounts OUTPUT_DIR BUCKET ENVIRONMENT ACCOUNTS_ID',
  );
  const selection = readJson(path.join(directory, 'accounts-selection.json'), 'accounts selection');
  const sourceCommit = stringField(selection.sourceCommit, 'source commit', /^[a-f0-9]{40}$/);
  requireValue(cleanCommit() === sourceCommit, 'published source revision differs from prepared checkout');
  const store = s3Store(bucket, environment);
  const current = readCurrent(store, accountsUnit, id);
  const expected = selection.previous === null ? null : parseRevisionRef(selection.previous, environment, 'accounts').ref;
  requireValue(sameRef(current?.ref, expected), 'accounts current receipt changed since preparation');
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const release = releaseAddresses('accounts', `${environment}__${id}`, rpc);
  const chain = environmentChain(environment);
  requireValue(release.chainId === chain.chainId, 'accounts state is on another chain than the environment');
  const pins = readJson(path.join(directory, 'account-factory-pins.json'), 'account factory pins');
  const adoption = adoptionAtPublish(selection, environment, id);
  const accountFactory = contractAddress(release, 'accountFactory');
  const contracts: AccountsContracts = {
    nameRegistry: contractAddress(release, 'nameRegistry'),
    accountMetadataRegistry: contractAddress(release, 'accountMetadataRegistry'),
    accountFactory,
    accountImplementation: adoption
      ? adoptedImplementation(rpc, accountFactory)
      : stringField(pins.implementation, 'account implementation', address),
  };
  if (adoption) {
    for (const name of ['nameRegistry', 'accountMetadataRegistry', 'accountFactory'] as const)
      requireValue(
        contracts[name].toLowerCase() === adoption.adoption[name].address,
        `Etherplan state holds another ${name} than the accounts seed adopts`,
      );
  }
  const owner = stringField(selection.owner, 'owner', address);
  const same = (actual: string, expectedValue: string, what: string) =>
    requireValue(actual.toLowerCase() === expectedValue.toLowerCase(), `${what} differs from the deployed contracts`);
  same(liveCall(rpc, contracts.nameRegistry, 'owner()(address)'), owner, 'NameRegistry owner');
  same(
    liveCall(rpc, contracts.nameRegistry, 'accountMetadataRegistry()(address)'),
    contracts.accountMetadataRegistry,
    'NameRegistry metadata registry',
  );
  same(contracts.accountFactory, String(pins.factory), 'account factory');
  same(liveCodeHash(contracts.accountFactory, rpc), String(pins.accountFactoryCodeHash), 'account factory code');
  same(
    liveCodeHash(contracts.accountImplementation, rpc),
    String(pins.accountImplementationCodeHash),
    'account implementation code',
  );
  const plans = { accounts: planRef(directory, bucket, environment, id) };
  const receipt = {
    stage: 'deployed',
    requires: {},
    sourceCommit,
    owner,
    domainOwner: stringField(selection.domainOwner, 'domain owner', address),
    l1ChainId: release.chainId,
    l1GenesisHash: release.genesisHash,
    contracts,
    accountFactoryPins: adoption ? { ...pins, implementation: contracts.accountImplementation } : pins,
    replaced: replacedContracts(current?.record.contracts, contracts),
    plans,
    ...(adoption && {
      adopted: {
        source: adoption.adoption.source,
        seedSha256: adoption.sha256,
        legacyNameCore: adoption.adoption.legacyNameCore,
        ...(adoption.adoption.legacyResolverOperator
          ? { legacyResolverOperator: adoption.adoption.legacyResolverOperator }
          : {}),
      } satisfies AccountsAdopted,
    }),
  };
  const { ref, record: published } = publishRevision(store, accountsUnit, id, receipt, { expected });
  writeJson(path.join(directory, 'accounts-output.json'), published);
  console.log(JSON.stringify(ref, null, 2));
}

// The seed that prepare adopted, unchanged since then, or undefined when prepare deployed the contracts.
function adoptionAtPublish(
  selection: Json,
  environment: string,
  id: string,
): { adoption: AccountsAdoption; sha256: string } | undefined {
  const seed = readAccountsSeed(environment, id);
  const prepared = (selection.adoption ?? null) === null ? undefined : record(selection.adoption, 'prepared adoption');
  requireValue(
    (seed === undefined) === (prepared === undefined) && (!seed || seed.sha256 === prepared!.seedSha256),
    'accounts seed changed since preparation',
  );
  return seed;
}

// The adopted factory's implementation, which its constructor created as its first contract.
function adoptedImplementation(rpc: string, factory: string): string {
  const implementation = stringField(
    liveCall(rpc, factory, 'implementation()(address)'),
    'account implementation',
    address,
  );
  const first = output('cast', ['compute-address', factory, '--nonce', '1']).split(/\s+/).at(-1)!;
  requireValue(
    implementation.toLowerCase() === first.toLowerCase(),
    'adopted account implementation is not the first contract its factory created',
  );
  return implementation;
}

function planRef(directory: string, bucket: string, environment: string, id: string): CatalogRef {
  const value = readJson(path.join(directory, 'plans', 'accounts-plan-ref.json'), 'accounts plan reference');
  const ref = parseCatalogRef(value, environment, `${unitDirectory('accounts', id)}/plans/accounts/`);
  fetchCatalogBytes(bucket, ref);
  return ref;
}
