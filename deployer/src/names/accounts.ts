import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { address, cleanCommit, record, requireValue, stringField } from '../lib/commands.js';
import { environmentChain } from '../lib/environment.js';
import { type CatalogRef, fetchCatalogBytes, parseCatalogRef } from '../lib/s3_catalog_store.js';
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
import { computeAccountFactoryPins } from '../resolver/account_factory_pins.js';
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

export type AccountsContracts = {
  nameRegistry: string;
  accountMetadataRegistry: string;
  accountFactory: string;
  accountImplementation: string;
};
export type AccountsBody = Json & { owner: string; domainOwner: string; contracts: AccountsContracts };
export type AccountsReceipt = UnitRecord<AccountsBody>;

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
  // The pipeline signs name-claim approvals with the owner keystore. The owner can move the role later.
  const domainOwner = owner;
  const current = readCurrent(store, accountsUnit, id);
  requireAnchor(accountsUnit, current, { owner, domainOwner } as AccountsBody, {});
  const chainId = environmentChain(environment).chainId;
  const pins = await computeAccountFactoryPins(chainId, etherplanMixer(environment, 'accounts', id));
  writeJson(path.join(directory, 'account-factory-pins.json'), pins);
  writeJson(path.join(directory, 'accounts-selection.json'), {
    owner,
    domainOwner,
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
    }),
    { mode: 0o600 },
  );
  console.log(JSON.stringify({ workspace: `${environment}__${id}`, owner }, null, 2));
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
  const contracts: AccountsContracts = {
    nameRegistry: contractAddress(release, 'nameRegistry'),
    accountMetadataRegistry: contractAddress(release, 'accountMetadataRegistry'),
    accountFactory: contractAddress(release, 'accountFactory'),
    accountImplementation: stringField(pins.implementation, 'account implementation', address),
  };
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
    accountFactoryPins: pins,
    replaced: replacedContracts(current?.record.contracts, contracts),
    plans,
  };
  const { ref, record: published } = publishRevision(store, accountsUnit, id, receipt, { expected });
  writeJson(path.join(directory, 'accounts-output.json'), published);
  console.log(JSON.stringify(ref, null, 2));
}

function planRef(directory: string, bucket: string, environment: string, id: string): CatalogRef {
  const value = readJson(path.join(directory, 'plans', 'accounts-plan-ref.json'), 'accounts plan reference');
  const ref = parseCatalogRef(value, environment, `${unitDirectory('accounts', id)}/plans/accounts/`);
  fetchCatalogBytes(bucket, ref);
  return ref;
}
