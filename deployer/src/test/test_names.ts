import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { BridgeReceipt } from '../bridge/bridge_receipt.js';
import { root } from '../lib/commands.js';
import { type Requires, publishRevision, readRecord, requireAnchor } from '../lib/unit_record.js';
import { type AccountsBody, type AccountsReceipt, accountsUnit } from '../names/accounts.js';
import {
  namesPlanInputs,
  repointVariable,
  requirePermanentAccountsContracts,
  requirePermanentContracts,
  reviewNamesPlan,
} from '../names/common.js';
import {
  executorResource,
  handoverFrom,
  nameCoreSipaFactories,
  nameCoreUnit,
  parseNameCoreSeedDocument,
  planRegistrationFactories,
  registrationResources,
  requireSeedRows,
  rowResources,
  targetTableRows,
} from '../names/name_core.js';
import {
  type ForwardingTableBody,
  forwardingTableBeneficiary,
  forwardingTableUnit,
  parseForwardingTableSeedDocument,
  resolveForwardingTable,
} from '../forwarding_table/forwarding_table.js';
import { operatorUnit, resolveOperator } from '../resolver/operator.js';
import { channelUnit } from '../channel/channel_record.js';
import {
  addBridge,
  addChannel,
  chain,
  channelCandidate,
  dependsOn,
  forwardingTableCandidate,
  hex,
  memoryStore,
  portal,
  sipaContracts,
  sipaFactories,
  tableRowsOf,
} from './fixtures.js';

type Json = Record<string, unknown>;
const owner = hex('0', 39) + 'b';
const fees = {
  feeTokenAddress: hex('5', 40),
  feeTokenCodeHash: hex('6', 64),
  registrationMin: '100',
  registrationFee: '20',
};
const sweepGasCeilings = { deposit: '290000', registration: '810000', add_passkey: '820000' };
const tip = (sweepTip: string, beneficiaryFee = '0') => ({ sweepTip, beneficiaryFee });
const sweepFees = { deposit: { dai: tip('1') }, registration: { dai: tip('2') } };

// A bridge at `bridgePortal`, with its L2 token bound to that Portal.
function bridgeAt(store: ReturnType<typeof memoryStore>, id: string, bridgePortal: string) {
  const base = addBridge(store, `${id}-base`);
  const l2Deployment = base.candidate.l2Deployment as Json;
  return addBridge(store, id, {
    portal: bridgePortal,
    l2Deployment: { ...l2Deployment, immutables: { ...(l2Deployment.immutables as Json), portal: bridgePortal } },
  });
}

function units() {
  const store = memoryStore();
  const accountsCandidate = (values: Json = {}) => ({
    stage: 'deployed',
    requires: {},
    owner,
    domainOwner: owner,
    l1ChainId: chain.chainId,
    l1GenesisHash: chain.genesisHash,
    contracts: {
      nameRegistry: hex('D', 40),
      accountMetadataRegistry: hex('E', 40),
      accountFactory: hex('0', 39) + '8',
      accountImplementation: hex('0', 39) + 'c',
    },
    ...values,
  });
  const accountsRef = store.addRecord(accountsUnit, 'acc-v1', accountsCandidate());
  const bridge = addBridge(store, 'brg-dai-v1');
  const channelRef = addChannel(store, 'chn-v1');
  type BridgeRefs = Record<string, typeof bridge.ref>;
  // The table deploys before name-core, whose SIPA factories pin it.
  const tableCandidate = (values: Json = {}) =>
    forwardingTableCandidate(store, { key: 'dai', ref: bridge.ref }, values) as never as ForwardingTableBody & {
      stage: string;
      requires: Requires;
    };
  const tableRef = store.addRecord(forwardingTableUnit, 'ftb-v1', tableCandidate());
  const nameCoreCandidate = (
    accounts = accountsRef,
    values: Json = {},
    bridges: BridgeRefs = { dai: bridge.ref },
    table = tableRef,
  ) => ({
    stage: 'deployed',
    requires: {
      accounts: dependsOn(store, 'identity', accounts),
      forwardingTable: dependsOn(store, 'identity', table),
      ...Object.fromEntries(
        Object.entries(bridges).map(([key, ref]) => [`bridge:${key}`, dependsOn(store, 'identity', ref)]),
      ),
      channel: dependsOn(store, 'identity', channelRef),
    },
    owner,
    initialBeneficiary: owner,
    feeTokenFunder: hex('f', 40),
    depositSubsidies: {},
    tableRows: tableRowsOf(Object.fromEntries(Object.keys(bridges).map(key => [key, { id: `brg-${key}-v1` }]))),
    seed: { ...fees, sweepGasCeilings, sweepFees },
    registrationFactories: [sipaFactories.registration],
    contracts: {
      ...sipaContracts,
      namePortal: hex('0', 39) + '1',
      registrationController: hex('F', 40),
      entryPoint: hex('0', 39) + 'e',
      resolver: hex('0', 39) + '5',
      resolverVerifier: hex('0', 39) + '6',
      resolverTranscript: hex('0', 39) + '7',
    },
    calls: {},
    ...values,
  });
  const nameCoreRef = store.addRecord(nameCoreUnit, 'nc-v1', nameCoreCandidate());
  return {
    store,
    accountsCandidate,
    accountsRef,
    bridge,
    channelRef,
    nameCoreCandidate,
    nameCoreRef,
    tableCandidate,
    tableRef,
  };
}

test('the name-core seed holds the fee token, the registration terms, the sweep gas ceilings and the sweep fees', () => {
  const terms = { ...fees, sweepFees };
  const seed = { ...terms, sweepGasCeilings };
  const lists = { droppedRegistrationFactories: [] };
  assert.deepEqual(parseNameCoreSeedDocument({ deployment: seed }), { ...seed, ...lists });
  assert.throws(() => parseNameCoreSeedDocument({ deployment: fees }), /missing or unexpected/);
  // A revision recorded before the seed held the ceilings and the sweep fees still parses.
  assert.deepEqual(parseNameCoreSeedDocument({ deployment: fees }, { recorded: true }), {
    ...fees,
    sweepGasCeilings: {},
    sweepFees: {},
    ...lists,
  });
  assert.throws(
    () => parseNameCoreSeedDocument({ deployment: { ...terms, sweepGasCeilings: { ...sweepGasCeilings, userOp: '1' } } }),
    /unknown SIPA type: userOp/,
  );
  // Every deposit subsidy lists each SIPA factory, so the seed sets the ceiling of each type.
  const { add_passkey: _, ...withoutAddPasskey } = sweepGasCeilings;
  assert.throws(
    () => parseNameCoreSeedDocument({ deployment: { ...terms, sweepGasCeilings: withoutAddPasskey } }),
    /sweep gas ceilings must list add_passkey/,
  );
  // A ceiling of 0 stops the add-passkey subsidy. Deposits and registrations keep theirs.
  const unsubsidized = { ...sweepGasCeilings, add_passkey: '0' };
  assert.deepEqual(parseNameCoreSeedDocument({ deployment: { ...terms, sweepGasCeilings: unsubsidized } }), {
    ...terms,
    sweepGasCeilings: unsubsidized,
    ...lists,
  });
  assert.throws(
    () => parseNameCoreSeedDocument({ deployment: { ...terms, sweepGasCeilings: { ...sweepGasCeilings, deposit: '0' } } }),
    /deposit sweep gas ceiling must be positive/,
  );
  assert.throws(
    () =>
      parseNameCoreSeedDocument({ deployment: { ...terms, sweepGasCeilings: { ...sweepGasCeilings, registration: '0' } } }),
    /registration sweep gas ceiling must be positive/,
  );
  assert.throws(() => parseNameCoreSeedDocument({ deployment: { ...terms, sweepGasCeilings: {} } }), /must list a SIPA type/);
  // The sweep fees list each SIPA type by row.
  assert.throws(
    () => parseNameCoreSeedDocument({ deployment: { ...seed, sweepFees: { ...sweepFees, updateMetadata: { dai: tip('1') } } } }),
    /sweep fees list an unknown SIPA type: updateMetadata/,
  );
  assert.throws(
    () => parseNameCoreSeedDocument({ deployment: { ...seed, sweepFees: { deposit: { DAI: tip('1') } } } }),
    /deposit sweep fees name an invalid row key: DAI/,
  );
  assert.throws(
    () => parseNameCoreSeedDocument({ deployment: { ...seed, sweepFees: { deposit: { dai: tip('0') } } } }),
    /sweepTip must be positive/,
  );
  // The dropped registration factories are a list of distinct addresses.
  const dropped = hex('1', 40).toLowerCase();
  assert.deepEqual(
    parseNameCoreSeedDocument({ deployment: { ...seed, droppedRegistrationFactories: [hex('1', 40)] } })
      .droppedRegistrationFactories,
    [dropped],
  );
  assert.throws(
    () => parseNameCoreSeedDocument({ deployment: { ...seed, droppedRegistrationFactories: [dropped, dropped] } }),
    /lists an address twice/,
  );
  // Sweep fees are per token and SIPA type, so the seed lists them under sweepFees.
  assert.throws(
    () => parseNameCoreSeedDocument({ deployment: { ...seed, depositFee: '1' } }),
    /missing or unexpected/,
  );
  assert.throws(() => parseNameCoreSeedDocument({ deployment: { ...seed, owner } }), /missing or unexpected/);
  assert.throws(() => parseNameCoreSeedDocument({ deployment: seed, policies: {} }), /only deployment/);
  assert.throws(
    () => parseNameCoreSeedDocument({ deployment: { ...seed, registrationFee: '100' } }),
    /does not deposit an amount into the Portal/,
  );
  assert.throws(() => parseNameCoreSeedDocument({ deployment: { ...seed, registrationMin: '0' } }), /must be positive/);
});

test('every checked-in name-core seed has the sweep gas ceilings that the forge tests measure', () => {
  const measured = readFileSync(path.join(root, 'l1-contracts/test/helpers/SweepGasCeilings.sol'), 'utf8');
  const ceiling = (name: string) =>
    measured.match(new RegExp(`SWEEP_GAS_${name.toUpperCase()}_CEILING = ([0-9_]+);`))?.[1]?.replaceAll('_', '');
  const seeds = path.join(root, 'environments/deployments/seeds');
  const files = readdirSync(seeds)
    .map(environment => path.join(seeds, environment, 'name-cores'))
    .filter(directory => existsSync(directory))
    .flatMap(directory => readdirSync(directory).map(file => path.join(directory, file)));
  assert.ok(files.length > 0);
  // A ceiling of 0 stops the subsidy, so it is not a measured ceiling.
  for (const file of files)
    for (const [name, gas] of Object.entries(parseNameCoreSeedDocument(JSON.parse(readFileSync(file, 'utf8'))).sweepGasCeilings))
      if (gas !== '0') assert.equal(gas, ceiling(name), `${path.relative(seeds, file)} ${name}`);
});

test('accounts keep their owner for life', () => {
  const f = units();
  const current = { ref: f.accountsRef, etag: '', record: f.store.read(f.accountsRef.path) } as never;
  requireAnchor(accountsUnit, current, { owner, domainOwner: owner } as AccountsBody, {});
  assert.throws(
    () => requireAnchor(accountsUnit, current, { owner: hex('1', 40), domainOwner: owner } as AccountsBody, {}),
    /owner is fixed for acc-v1; a new value needs a new accounts ID/,
  );
});

test('a name-core run reads only the fields it needs from its previous revision', () => {
  const f = units();
  // A revision that the earlier name-core code recorded links the table and has other contracts.
  const { depositSIPAFactory: _d, registrationSIPAFactory: _r, addPasskeySIPAFactory: _a, ...earlierContracts } =
    f.nameCoreCandidate().contracts;
  const earlier = f.store.addRecord(
    nameCoreUnit,
    'nc-v0',
    f.nameCoreCandidate(f.accountsRef, {
      requires: {
        accounts: dependsOn(f.store, 'identity', f.accountsRef),
        forwardingTable: dependsOn(f.store, 'exact', f.tableRef),
        channel: dependsOn(f.store, 'identity', f.channelRef),
      },
      forwardingTable: hex('7', 39) + 'a',
      sipaFactoryGeneration: 0,
      seed: fees,
      registrationFactories: undefined,
      contracts: { ...earlierContracts, sipaFactory: hex('0', 39) + '2', userOpSIPA: hex('0', 38) + '1d' },
    }),
  );
  const previous = f.store.read(earlier.path) as never as Parameters<typeof nameCoreSipaFactories>[0];
  const record = nameCoreUnit.parseBody(previous as never, { requires: (previous as { requires: Requires }).requires } as never);
  assert.equal(record.contracts.registrationSIPAFactory, undefined);
  assert.equal(record.registrationFactories, undefined);
  // It has no whitelist, so the controller allows only the current registration factory, as on a first deployment.
  const plan = planRegistrationFactories({
    previous: record.registrationFactories,
    registrationFactory: sipaFactories.registration,
    droppedFactories: [],
  });
  assert.deepEqual(plan, { whitelist: [sipaFactories.registration], dropped: [] });
  // A unit that needs the SIPA factories does not take it.
  assert.throws(() => nameCoreSipaFactories(record as never), /records no SIPA factory and implementation of each type/);
});

test('name-core stays on its accounts and initial beneficiary, and binds the bridge of each row', () => {
  const f = units();
  const moved = publishRevision(
    f.store,
    nameCoreUnit,
    'nc-v1',
    f.nameCoreCandidate(f.accountsRef, { contracts: { ...f.nameCoreCandidate().contracts, depositSIPA: hex('3', 40) } }),
  );
  assert.equal(moved.published, true);
  assert.deepEqual(Object.keys(moved.record.requires), ['accounts', 'forwardingTable', 'bridge:dai', 'channel']);
  assert.equal(moved.record.requires['bridge:dai']?.pin, 'identity');
  // Its SIPA factories pin the table, which is fixed for its ID, so any revision of the table serves.
  assert.equal(moved.record.requires.forwardingTable?.pin, 'identity');
  // A new row, for example a new token, is a new name-core revision under the same ID.
  const susds = bridgeAt(f.store, 'brg-susds-v1', hex('3', 40));
  assert.equal(
    publishRevision(
      f.store,
      nameCoreUnit,
      'nc-v1',
      f.nameCoreCandidate(f.accountsRef, { depositSubsidies: { susds: hex('6', 40) } }, { dai: f.bridge.ref, susds: susds.ref }),
    ).published,
    true,
  );

  const otherAccounts = f.store.addRecord(accountsUnit, 'acc-v2', f.accountsCandidate());
  assert.throws(
    () => publishRevision(f.store, nameCoreUnit, 'nc-v1', f.nameCoreCandidate(otherAccounts)),
    /accounts is fixed for nc-v1; a new value needs a new name core ID/,
  );
  assert.throws(
    () => publishRevision(f.store, nameCoreUnit, 'nc-v1', f.nameCoreCandidate(f.accountsRef, { initialBeneficiary: hex('c', 40) })),
    /initialBeneficiary is fixed for nc-v1/,
  );
});

test("the forwarding-table seed names the beneficiary row, whose bridge's FPC funder is the beneficiary", () => {
  assert.deepEqual(parseForwardingTableSeedDocument({ beneficiaryRow: 'dai' }), { beneficiaryRow: 'dai' });
  const funder = hex('f', 40);
  assert.equal(forwardingTableBeneficiary({ fpcFunder: funder } as BridgeReceipt), funder.toLowerCase());
  // Name-core holds the rows and their fees; the seed names a row, not an address.
  assert.throws(
    () => parseForwardingTableSeedDocument({ beneficiaryRow: 'dai', rows: { dai: { factories: {} } } }),
    /must contain only beneficiaryRow/,
  );
  assert.throws(() => parseForwardingTableSeedDocument({ beneficiary: hex('b', 40) }), /must contain only beneficiaryRow/);
  // The table reads only the bridge of its beneficiary row.
  const f = units();
  const resolved = resolveForwardingTable(f.store, { beneficiaryRow: 'dai' }, { dai: f.bridge.ref });
  assert.deepEqual(Object.keys(resolved.requires), ['bridge:dai']);
  assert.throws(
    () => resolveForwardingTable(f.store, { beneficiaryRow: 'dai' }, { usdc: f.bridge.ref }),
    /the bridges of the run have no beneficiary row dai/,
  );
});

test('a forwarding table keeps its address and beneficiary row, and only its beneficiary moves', () => {
  const f = units();
  // The constructor inputs, the table address and the beneficiary row are fixed for the ID.
  for (const [field, value] of [
    ['owner', hex('2', 40)],
    ['rollupVersion', '7'],
    ['initialBeneficiary', hex('c', 40)],
    ['table', hex('9', 40)],
  ] as const) {
    assert.throws(
      () => publishRevision(f.store, forwardingTableUnit, 'ftb-v1', f.tableCandidate({ [field]: value })),
      new RegExp(`${field} is fixed for ftb-v1; a new value needs a new forwarding table ID`),
    );
  }
  const susds = bridgeAt(f.store, 'brg-susds-v1', hex('3', 40));
  assert.throws(
    () =>
      publishRevision(f.store, forwardingTableUnit, 'ftb-v1', {
        ...f.tableCandidate({ beneficiaryRow: 'susds' }),
        requires: { 'bridge:susds': dependsOn(f.store, 'identity', susds.ref) },
      }),
    /beneficiaryRow is fixed for ftb-v1/,
  );
  // The beneficiary can move.
  assert.equal(
    publishRevision(f.store, forwardingTableUnit, 'ftb-v1', f.tableCandidate({ beneficiary: hex('c', 40) })).published,
    true,
  );
  // The table requires only the bridge of its beneficiary row.
  assert.throws(
    () =>
      publishRevision(f.store, forwardingTableUnit, 'ftb-v1', {
        ...f.tableCandidate(),
        requires: { ...f.tableCandidate().requires, 'bridge:susds': dependsOn(f.store, 'identity', susds.ref) },
      }),
    /a forwarding table requires only the bridge of its beneficiary row/,
  );
});

test('an operator stays on its accounts and operator address, and follows name-core, table and channel', () => {
  const f = units();
  const resolved = resolveOperator(f.store, f.accountsRef, f.nameCoreRef, f.tableRef, f.channelRef);
  assert.equal(resolved.requires.nameCore?.pin, 'exact');
  assert.equal(resolved.requires.forwardingTable?.id, 'ftb-v1');
  const candidate = (requires: typeof resolved.requires, values: Json = {}) => ({
    stage: 'deployed',
    requires,
    operator: owner,
    entry: {
      publicKey: { x: '1', y: '2' },
      l2Address: hex('a', 64),
      url: 'https://rop-v1.example/x',
      forwardingTable: hex('7', 39) + 'a',
    },
    ...values,
  });
  publishRevision(f.store, operatorUnit, 'rop-v1', candidate(resolved.requires));
  // A name-core revision whose factories pin a new table moves the operator to that table.
  const table = f.store.addRecord(forwardingTableUnit, 'ftb-v2', f.tableCandidate({ table: hex('7', 39) + 'b' }));
  const core = f.store.addRecord(
    nameCoreUnit,
    'nc-v1',
    f.nameCoreCandidate(
      f.accountsRef,
      { contracts: { ...f.nameCoreCandidate().contracts, depositSIPAFactory: hex('9', 40) } },
      undefined,
      table,
    ),
    { previous: f.nameCoreRef },
  );
  assert.throws(
    () => resolveOperator(f.store, f.accountsRef, core, f.tableRef, f.channelRef),
    /the SIPA factories of name-core pin another forwarding table/,
  );
  const moved = resolveOperator(f.store, f.accountsRef, core, table, f.channelRef);
  assert.equal(publishRevision(f.store, operatorUnit, 'rop-v1', candidate(moved.requires)).published, true);
  assert.throws(
    () => publishRevision(f.store, operatorUnit, 'rop-v1', candidate(moved.requires, { operator: hex('2', 40) })),
    /operator is fixed for rop-v1/,
  );

  const otherAccounts = f.store.addRecord(accountsUnit, 'acc-v2', f.accountsCandidate());
  assert.throws(
    () => resolveOperator(f.store, otherAccounts, f.nameCoreRef, f.tableRef, f.channelRef),
    /name-core is bound to other accounts/,
  );

  const otherL2 = addChannel(f.store, 'chn-v2', { rollupVersion: '7', rollup: hex('3', 40) });
  assert.throws(
    () => resolveOperator(f.store, f.accountsRef, f.nameCoreRef, f.tableRef, otherL2),
    /channel is on another L2/,
  );
  // An entry from before the forwarding table names the Portal in the same slot; it reads as the table.
  assert.equal(
    operatorUnit.parseBody(
      { operator: owner, entry: { publicKey: { x: '1', y: '2' }, l2Address: hex('a', 64), url: 'https://x.example/y', oxidePortal: portal } },
      { kind: 'operator', id: 'rop-v0', environment: 'dev', stage: 'deployed', previous: null, requires: {
        accounts: resolved.requires.accounts!, nameCore: resolved.requires.nameCore!,
        bridge: dependsOn(f.store, 'identity', f.bridge.ref), channel: resolved.requires.channel!,
      } },
    ).entry.forwardingTable,
    portal,
  );
});

test('a name-core binds a channel, and its operator serves that channel', () => {
  const f = units();
  const nameCore = f.store.read(f.nameCoreRef.path) as { requires: Requires };
  assert.equal(nameCore.requires.channel?.id, 'chn-v1');
  assert.equal(nameCore.requires.channel?.pin, 'identity');
  const sameL2 = addChannel(f.store, 'chn-v3');
  assert.throws(
    () => resolveOperator(f.store, f.accountsRef, f.nameCoreRef, f.tableRef, sameL2),
    /name-core is bound to another channel/,
  );
});

test("each row's deposit subsidy takes the channel's executor", () => {
  const executor = executorResource({ address: hex('B', 40), codeHash: hex('b', 64) });
  assert.match(executor, /resource "external" "operationExecutor" \{\n  address = "0xB{40}"\n  code_hash = "0xb{64}"\n\}/);
  const row = rowResources('dai', {
    portal: portal,
    portalCodeHash: hex('1', 64),
    token: hex('5', 40),
    priceFeed: hex('c', 40),
    priceFeedCodeHash: hex('c', 64),
    config: ['1', '2', '3'],
    sweepGasCeilings,
  });
  assert.match(row, /externals\.portal_dai\.address,\n    externals\.operationExecutor\.address,/);
  assert.match(row, /EXECUTOR = externals\.operationExecutor\.address/);
  assert.match(row, /default = \["0", "0", "0"\]/);
  // The subsidy starts with no ceilings; one owner call sets each, so a new ceiling keeps the subsidy's address.
  assert.match(row, /externals\.priceFeed_dai\.address,\n    \[\],\n  \]/);
  assert.doesNotMatch(row, /SIPA_FACTORY/);
  // The call lists the SIPA factory of the type with its ceiling.
  assert.match(
    row,
    /resource "call" "setSweepGasCeiling_dai_registration" \{\n  target = contracts\.depositSubsidy_dai\n  method = "setSweepGasCeiling"\n  args = \[contracts\.registrationSIPAFactory\.address, "810000"\]/,
  );
  assert.match(
    row,
    /getter = "\$sweepGasCeilings"\n  args = \[contracts\.depositSIPAFactory\.address\]\n  before = var\.previousSweepGasCeiling_dai_deposit\n  equals = \[true, "290000"\]/,
  );
  assert.match(row, /variable "previousSweepGasCeiling_dai_deposit" \{\n  default = \[false, "0"\]\n\}/);
});

test('a ceiling of 0 lists the SIPA factory on the deposit subsidy with no subsidy', () => {
  const row = rowResources('dai', {
    portal: portal,
    portalCodeHash: hex('1', 64),
    token: hex('5', 40),
    priceFeed: hex('c', 40),
    priceFeedCodeHash: hex('c', 64),
    config: ['1', '2', '3'],
    sweepGasCeilings: { ...sweepGasCeilings, add_passkey: '0' },
  });
  // The subsidy accepts the SIPAs of a factory only when it lists it, so a ceiling of 0 still lists the factory.
  assert.match(
    row,
    /resource "call" "setSweepGasCeiling_dai_add_passkey" \{\n  target = contracts\.depositSubsidy_dai\n  method = "setSweepGasCeiling"\n  args = \[contracts\.addPasskeySIPAFactory\.address, "0"\]/,
  );
  assert.match(
    row,
    /getter = "\$sweepGasCeilings"\n  args = \[contracts\.addPasskeySIPAFactory\.address\]\n  before = var\.previousSweepGasCeiling_dai_add_passkey\n  equals = \[true, "0"\]/,
  );
});

test('a channel ID stays on one L2', () => {
  const f = units();
  assert.throws(
    () => publishRevision(f.store, channelUnit, 'chn-v1', channelCandidate({ rollupVersion: '7', rollup: hex('3', 40) }) as never),
    /rollupVersion, rollup are fixed for chn-v1; a new value needs a new channel ID/,
  );
});

function planFile(directory: string, resources: Json[]): string {
  const file = path.join(directory, 'plan.json');
  writeFileSync(file, JSON.stringify({ planHash: hex('1', 64), resources, warnings: [] }));
  return file;
}

const repoint = (actual: unknown) => ({
  id: 'call:setResolver',
  action: 'conflict',
  address: hex('D', 40),
  observation: {
    reasons: ['Binding resolver is neither the allowed before value nor the desired value.'],
    bindingChecks: [{ observed: 'other', actual }],
  },
});

test('a repoint call starts from the value the current receipt recorded, and nothing else', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'names-plan-'));
  try {
    const recorded = path.join(directory, 'calls.json');
    const out = path.join(directory, 'previous.ethpvars');
    const resolver = (hex('0', 39) + '5').toLowerCase();
    writeFileSync(
      recorded,
      JSON.stringify({
        setResolver: resolver,
        setDepositConfig_dai: ['1', '2', '3'],
        setSweepGasCeiling_dai_deposit: [true, '290000'],
      }),
    );
    namesPlanInputs(['name-core', planFile(directory, [repoint(resolver)]), recorded, out]);
    assert.equal(readFileSync(out, 'utf8'), `previousResolver = "${resolver}"\n`);
    // Each case below is a separate release, so none starts from the values an earlier pass found.
    const fresh = () => rmSync(`${out}.json`, { force: true });

    fresh();
    // Name-core has one deposit-config call for each forwarding-table row.
    const config = {
      id: 'call:setDepositConfig_dai',
      action: 'conflict',
      address: hex('A', 40),
      observation: { bindingChecks: [{ observed: 'other', actual: ['1', '2', '3'] }] },
    };
    namesPlanInputs(['name-core', planFile(directory, [config]), recorded, out]);
    assert.equal(readFileSync(out, 'utf8'), 'previousDepositConfig_dai = ["1","2","3"]\n');
    // A later pass over the same release keeps what the earlier one found.
    namesPlanInputs(['name-core', planFile(directory, [repoint(resolver)]), recorded, out]);
    assert.equal(
      readFileSync(out, 'utf8'),
      `previousDepositConfig_dai = ["1","2","3"]\npreviousResolver = "${resolver}"\n`,
    );
    fresh();

    // Name-core has one sweep-gas-ceiling call for each row and SIPA type.
    const ceiling = (actual: [boolean, string]) => ({
      id: 'call:setSweepGasCeiling_dai_deposit',
      action: 'conflict',
      address: hex('A', 40),
      observation: { bindingChecks: [{ observed: 'other', actual }] },
    });
    namesPlanInputs(['name-core', planFile(directory, [ceiling([true, '290000'])]), recorded, out]);
    assert.equal(readFileSync(out, 'utf8'), 'previousSweepGasCeiling_dai_deposit = [true,"290000"]\n');
    fresh();
    // A ceiling the owner changed by hand is not the recorded value.
    assert.throws(
      () => namesPlanInputs(['name-core', planFile(directory, [ceiling([true, '300000'])]), recorded, out]),
      /changed outside the deployer/,
    );
    fresh();

    assert.throws(
      () => namesPlanInputs(['name-core', planFile(directory, [repoint(hex('9', 40))]), recorded, out]),
      /changed outside the deployer/,
    );
    writeFileSync(recorded, '{}');
    assert.throws(
      () => namesPlanInputs(['name-core', planFile(directory, [repoint(resolver)]), recorded, out]),
      /no receipt recorded a value/,
    );
    // A new AccountMetadataRegistry code repoints the NameRegistry from the registry the receipt recorded.
    fresh();
    const registry = hex('e', 40);
    writeFileSync(recorded, JSON.stringify({ setAccountMetadataRegistry: registry }));
    namesPlanInputs(['accounts', planFile(directory, [{ ...repoint(registry), id: 'call:setAccountMetadataRegistry' }]), recorded, out]);
    assert.equal(readFileSync(out, 'utf8'), `previousAccountMetadataRegistry = "${registry}"\n`);
    // A factory creates its implementation, so name-core has no bless call to repoint.
    assert.equal(repointVariable('name-core', 'call:blessDepositSIPA'), undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a name plan may deploy and call anything, but never with a conflict or duplicate address', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'names-review-'));
  try {
    const deploy = (id: string, address: string) => ({ id, action: 'deploy', address });
    reviewNamesPlan(['name-core', planFile(directory, [deploy('contract:a', hex('1', 40)), deploy('contract:b', hex('2', 40))])]);
    assert.throws(
      () => reviewNamesPlan(['name-core', planFile(directory, [deploy('contract:a', hex('1', 40)), repoint(hex('9', 40))])]),
      /call:setResolver is conflict \(Binding resolver/,
    );
    assert.throws(
      () => reviewNamesPlan(['name-core', planFile(directory, [deploy('contract:a', hex('1', 40)), deploy('contract:b', hex('1', 40))])]),
      /duplicate contract addresses/,
    );
    assert.throws(() => reviewNamesPlan(['accounts', planFile(directory, [])]), /usage/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an accounts plan deploys the NameRegistry and account factory once and never moves them', () => {
  const planned = (id: string, action: string, previousAddress: string | null) => ({
    id,
    action,
    address: hex('2', 40),
    observation: { stateComparison: { previousAddress } },
  });
  requirePermanentAccountsContracts([
    planned('contract:nameRegistry', 'deploy', null),
    planned('contract:accountFactory', 'deploy', null),
  ]);
  requirePermanentAccountsContracts([planned('contract:nameRegistry', 'reuse', hex('1', 40))]);
  requirePermanentAccountsContracts([planned('contract:accountMetadataRegistry', 'deploy', hex('1', 40))]);
  for (const id of ['contract:nameRegistry', 'contract:accountFactory']) {
    assert.throws(
      () => requirePermanentAccountsContracts([planned(id, 'deploy', hex('1', 40))]),
      new RegExp(`${id} would move from 0x1{40} to 0x2{40}; .* needs a new accounts ID`),
    );
  }
});

test('a forwarding-table plan deploys the table once and never moves it', () => {
  const planned = (action: string, previousAddress: string | null) => ({
    id: 'contract:forwardingTable',
    action,
    address: hex('2', 40),
    observation: { stateComparison: { previousAddress } },
  });
  requirePermanentContracts('forwarding-table', [planned('deploy', null)]);
  requirePermanentContracts('forwarding-table', [planned('reuse', hex('1', 40))]);
  assert.throws(
    () => requirePermanentContracts('forwarding-table', [planned('deploy', hex('1', 40))]),
    /contract:forwardingTable would move from 0x1{40} to 0x2{40}; every SIPA factory pins the table/,
  );
});

test('name-core has a SIPA factory and implementation of each type', () => {
  const f = units();
  const core = f.store.read(f.nameCoreRef.path) as never as Parameters<typeof nameCoreSipaFactories>[0];
  assert.deepEqual(nameCoreSipaFactories(core), sipaFactories);
  // A new SIPA implementation is a new factory, under the same name-core ID.
  const moved = publishRevision(
    f.store,
    nameCoreUnit,
    'nc-v1',
    f.nameCoreCandidate(f.accountsRef, { contracts: { ...f.nameCoreCandidate().contracts, depositSIPAFactory: hex('9', 40) } }),
  );
  assert.equal(moved.published, true);
});

test("name-core lists its factory of each SIPA type on each row, with the seed's fees", () => {
  const rows = {
    dai: { bridge: 'brg-dai-v1', token: hex('5', 40), portal },
    susds: { bridge: 'brg-susds-v1', token: hex('4', 40), portal: hex('3', 40) },
  };
  const fees = { ...sweepFees, deposit: { ...sweepFees.deposit, susds: tip('3') } };
  assert.deepEqual(targetTableRows(rows, fees, sipaFactories), {
    dai: {
      ...rows.dai,
      factories: {
        [sipaFactories.deposit]: { sipaType: 'deposit', ...tip('1') },
        [sipaFactories.registration]: { sipaType: 'registration', ...tip('2') },
      },
    },
    // A row lists only the SIPA types that the seed lists fees for.
    susds: { ...rows.susds, factories: { [sipaFactories.deposit]: { sipaType: 'deposit', ...tip('3') } } },
  });
});

test("the name-core seed rows are the bridges of the run, and only the table's beneficiary row charges a fee", () => {
  const seed = parseNameCoreSeedDocument({ deployment: { ...fees, sweepGasCeilings, sweepFees } });
  const dai = { token: fees.feeTokenAddress };
  requireSeedRows(seed, { dai }, 'dai');
  assert.throws(
    () => requireSeedRows(seed, { dai, susds: { token: hex('4', 40) } }, 'dai'),
    /the name-core seed rows \(dai\) differ from the bridges of the run \(dai, susds\)/,
  );
  // Registrations settle in the fee token, and the registration fee pays the registration sweep tip of its row.
  assert.throws(
    () => requireSeedRows({ ...seed, sweepFees: { deposit: sweepFees.deposit } }, { dai }, 'dai'),
    /row dai has the fee token, so the seed must list its registration fees/,
  );
  assert.throws(
    () => requireSeedRows({ ...seed, sweepFees: { ...sweepFees, registration: { dai: tip('21') } } }, { dai }, 'dai'),
    /registration fee is below the registration sweep tip of row dai/,
  );
  // The FPC funder converts only its bridge's token, so another row cannot charge a beneficiary fee.
  const charged = { ...sweepFees, deposit: { dai: tip('1', '5') } };
  requireSeedRows({ ...seed, sweepFees: charged }, { dai }, 'dai');
  assert.throws(
    () => requireSeedRows({ ...seed, sweepFees: charged }, { dai }, 'susds'),
    /row dai charges a deposit beneficiary fee, but only the beneficiary row susds of the forwarding table can/,
  );
});

test('the controller whitelist keeps the registration factories of pending registrations', () => {
  const lower = (value: string) => value.toLowerCase();
  const registration = lower(hex('2', 40));
  const earlier = lower(hex('3', 40));
  const older = lower(hex('4', 40));
  const plan = (previous: string[] | undefined, dropped: string[] = []) =>
    planRegistrationFactories({ previous, registrationFactory: registration, droppedFactories: dropped });
  // A first revision allows only its registration factory.
  assert.deepEqual(plan(undefined), { whitelist: [registration], dropped: [] });
  // A new registration factory joins the whitelist, which keeps the earlier factories.
  const grown = plan([earlier, older]);
  assert.deepEqual(grown, { whitelist: [registration, earlier, older].sort(), dropped: [] });
  // A drop leaves the whitelist, and the owner removes it.
  assert.deepEqual(plan(grown.whitelist, [older]), { whitelist: [registration, earlier].sort(), dropped: [older] });
  // The current registration factory cannot leave the whitelist.
  assert.throws(() => plan(undefined, [registration]), /drops the current registration factory/);
});

test('a new name-core ID keeps the whitelist of the name-core it takes the NameRegistry over from', () => {
  const f = units();
  const accounts = readRecord(f.store, accountsUnit, f.accountsRef) as AccountsReceipt;
  const controller = f.nameCoreCandidate().contracts.registrationController.toLowerCase();
  const resolver = f.nameCoreCandidate().contracts.resolver.toLowerCase();
  assert.deepEqual(handoverFrom(f.store, accounts, controller, resolver), {
    calls: { setRegistrationController: controller, setResolver: resolver },
    registrationFactories: [sipaFactories.registration.toLowerCase()],
  });
});

test('the whitelist calls run before the NameRegistry points at the controller', () => {
  const earlier = hex('3', 40).toLowerCase();
  const older = hex('4', 40).toLowerCase();
  const resources = registrationResources({ whitelist: [earlier], dropped: [older] });
  const allow = `allowRegistrationFactory_${earlier.slice(2)}`;
  const drop = `dropRegistrationFactory_${older.slice(2)}`;
  assert.match(
    resources,
    new RegExp(`resource "call" "${allow}" \\{\\n  target = contracts\\.registrationController\\n  method = "setRegistrationFactory"\\n  args = \\["${earlier}", true\\]\\n  owner_only = true`),
  );
  assert.match(resources, new RegExp(`getter = "isRegistrationFactory"\\n  args = \\["${older}"\\]\\n  before = true\\n  equals = false`));
  assert.match(
    resources,
    new RegExp(
      `resource "call" "setRegistrationController" \\{[^}]*after = \\[contracts\\.registrationController, calls\\.addFeeTokenBeneficiary, calls\\.${allow}, calls\\.${drop}\\]`,
    ),
  );
});
