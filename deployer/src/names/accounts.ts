import { existsSync, readFileSync } from 'node:fs';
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
import { type CatalogRef, sha256 } from '../lib/s3_catalog_store.js';
import { seedName } from '../lib/seed_name.js';
import { etherplanMixer, parseUnitId } from '../lib/unit_id.js';
import {
  type Store,
  type UnitRecord,
  type UnitSpec,
  anchorSha256,
  parseRevisionRef,
  publishRevision,
  readCurrent,
  readRecord,
  requireAnchor,
  s3Store,
  sameRef,
  unchangedRevision,
} from '../lib/unit_record.js';
import { type UnitResult, unitResource } from '../lib/unit_result.js';
import { type AdoptedAccountFactory, computeAccountFactoryPins } from '../resolver/account_factory_pins.js';
import {
  domainOwner as domainOwnerSetting,
  liveCall,
  liveCodeHash,
  nameOwner,
  replacedContracts,
  zeroAddress,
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
// What an adopted accounts revision records about its seed.
export type AccountsAdopted = { source: string; seedSha256: string; legacyNameCore: LegacyNameCore };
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

function exactFields(value: Json, fields: string[], what: string): void {
  requireValue(
    Object.keys(value).every(key => fields.includes(key)) && fields.every(key => key in value),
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
  exactFields(a, adoptionFields, 'accounts seed adopt');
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
  const seeds = path.join(root, 'environments/deployments/seeds', environment);
  const file = path.join(seeds, 'accounts', `${seedName(environment, id)}.json`);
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
  exactFields(a, ['source', 'seedSha256', 'legacyNameCore'], 'accounts adopted');
  return {
    source: stringField(a.source, 'adoption source'),
    seedSha256: stringField(a.seedSha256, 'adoption seed SHA-256', /^[a-f0-9]{64}$/),
    legacyNameCore: legacyNameCore(a.legacyNameCore, 'adopted legacy name-core'),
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

// The root values, pins and evidence for one accounts instance. The caller writes the files.
export async function accountsInputs(bucket: string, environment: string, id: string) {
  parseUnitId('accounts', id);
  const store = s3Store(bucket, environment);
  const owner = nameOwner(environment);
  const seed = readAccountsSeed(environment, id);
  const adoption = seed?.adoption;
  // Adopted contracts keep their domain owner, so the environment must hold that key.
  const domainOwner = domainOwnerSetting(environment);
  requireValue(
    !adoption || adoption.domainOwner === domainOwner.toLowerCase(),
    `DOMAIN_OWNER is not the domain owner ${adoption?.domainOwner} of the adopted NameRegistry`,
  );
  const current = readCurrent(store, accountsUnit, id);
  requireAnchor(accountsUnit, current, { owner, domainOwner } as AccountsBody, {});
  const chain = environmentChain(environment);
  const chainId = chain.chainId;
  if (current)
    requireValue(
      current.record.l1ChainId === chainId &&
        String(current.record.l1GenesisHash).toLowerCase() === chain.genesisHash.toLowerCase(),
      `L1 chain is fixed for accounts ${id}`,
    );
  const mixer = etherplanMixer(environment, 'accounts', id);
  const pins = adoption
    ? ({
        chainId,
        adopted: true,
        factory: adoption.accountFactory.address,
        accountFactoryCodeHash: adoption.accountFactory.codeHash,
        accountImplementationCodeHash: adoption.accountImplementationCodeHash,
      } satisfies AdoptedAccountFactory)
    : await computeAccountFactoryPins(chainId, mixer);
  const previousRegistry = current?.record.contracts.accountMetadataRegistry.toLowerCase();
  return {
    variables: {
      accounts: {
        main: {
          mixer,
          owner,
          domainOwner,
          accountFactoryCodeHash: pins.accountFactoryCodeHash,
          accountImplementationCodeHash: pins.accountImplementationCodeHash,
          previousAccountMetadataRegistry: previousRegistry ?? zeroAddress,
          existing: adoption
            ? {
                nameRegistry: adoption.nameRegistry.address,
                nameRegistryCodeHash: adoption.nameRegistry.codeHash,
                accountMetadataRegistry: adoption.accountMetadataRegistry.address,
                accountMetadataRegistryCodeHash: adoption.accountMetadataRegistry.codeHash,
                accountFactory: adoption.accountFactory.address,
              }
            : null,
        },
      },
    },
    pins,
    adoption,
    identity: {
      kind: 'accounts' as const,
      id,
      anchorSha256: anchorSha256(accountsUnit, { owner, domainOwner } as AccountsBody, {}),
    },
    selection: {
      owner,
      domainOwner,
      adoption: seed ? { seedSha256: seed.sha256 } : null,
      sourceCommit: cleanCommit(),
      previous: current?.ref ?? null,
    },
    calls: previousRegistry ? { setAccountMetadataRegistry: previousRegistry } : {},
  };
}

// Publishes the accounts of the completed root. `evidence` is the accounts evidence of prepare_root_inputs, and
// `unit` is the result of the accounts module.
export function publishAccounts(
  bucket: string,
  environment: string,
  id: string,
  evidence: Json,
  unit: UnitResult,
): CatalogRef {
  const selection = record(evidence.selection, 'accounts selection');
  const sourceCommit = stringField(selection.sourceCommit, 'source commit', /^[a-f0-9]{40}$/);
  requireValue(cleanCommit() === sourceCommit, 'published source revision differs from prepared checkout');
  const store = s3Store(bucket, environment);
  const current = readCurrent(store, accountsUnit, id);
  const expected =
    selection.previous === null ? null : parseRevisionRef(selection.previous, environment, 'accounts').ref;
  requireValue(sameRef(current?.ref, expected), 'accounts current receipt changed since preparation');
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const chain = environmentChain(environment);
  const pins = record(evidence.pins, 'account factory pins');
  const adoption = adoptionAtPublish(selection, environment, id);
  const accountFactory = unitResource(unit, 'contract', 'accountFactory').address;
  const contracts: AccountsContracts = {
    nameRegistry: unitResource(unit, 'contract', 'nameRegistry').address,
    accountMetadataRegistry: unitResource(unit, 'contract', 'accountMetadataRegistry').address,
    accountFactory,
    accountImplementation: adoption
      ? adoptedImplementation(rpc, accountFactory, String(pins.accountImplementationCodeHash))
      : stringField(pins.implementation, 'account implementation', address),
  };
  if (adoption) {
    for (const name of ['nameRegistry', 'accountMetadataRegistry', 'accountFactory'] as const)
      requireValue(
        contracts[name].toLowerCase() === adoption.adoption[name].address,
        `the root result holds another ${name} than the accounts seed adopts`,
      );
  }
  const owner = stringField(selection.owner, 'owner', address);
  const same = (actual: string, expectedValue: string, what: string) =>
    requireValue(actual.toLowerCase() === expectedValue.toLowerCase(), `${what} differs from the deployed contracts`);
  same(contracts.accountFactory, String(pins.factory), 'account factory');
  const receipt = {
    stage: 'deployed',
    requires: {},
    sourceCommit,
    owner,
    domainOwner: stringField(selection.domainOwner, 'domain owner', address),
    l1ChainId: chain.chainId,
    l1GenesisHash: chain.genesisHash,
    contracts,
    accountFactoryPins: adoption ? { ...pins, implementation: contracts.accountImplementation } : pins,
    replaced: replacedContracts(current?.record.contracts, contracts),
    ...(adoption && {
      adopted: {
        source: adoption.adoption.source,
        seedSha256: adoption.sha256,
        legacyNameCore: adoption.adoption.legacyNameCore,
      } satisfies AccountsAdopted,
    }),
  };
  // Accounts that would publish nothing keep their current revision. The contracts of a new revision are read on the
  // chain first.
  const unchanged = unchangedRevision(store, accountsUnit, id, receipt, { expected });
  if (unchanged) return unchanged;
  same(liveCall(rpc, contracts.nameRegistry, 'owner()(address)'), owner, 'NameRegistry owner');
  same(
    liveCall(rpc, contracts.nameRegistry, 'accountMetadataRegistry()(address)'),
    contracts.accountMetadataRegistry,
    'NameRegistry metadata registry',
  );
  same(liveCodeHash(contracts.accountFactory, rpc), String(pins.accountFactoryCodeHash), 'account factory code');
  same(
    liveCodeHash(contracts.accountImplementation, rpc),
    String(pins.accountImplementationCodeHash),
    'account implementation code',
  );
  return publishRevision(store, accountsUnit, id, receipt, { expected }).ref;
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

// The adopted factory's implementation, which its constructor created as its first contract. The root has no pin for
// it, so its code is compared with the pin of the seed here, where it is read.
function adoptedImplementation(rpc: string, factory: string, codeHash: string): string {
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
  requireValue(
    liveCodeHash(implementation, rpc).toLowerCase() === codeHash.toLowerCase(),
    'adopted account implementation code differs from the accounts seed',
  );
  return implementation;
}
