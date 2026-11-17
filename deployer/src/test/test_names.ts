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
  rowResources,
} from '../names/name_core.js';
import {
  type ForwardingTableBody,
  forwardingTableBeneficiary,
  forwardingTableUnit,
  parseForwardingTableSeedDocument,
  resolveForwardingTable,
  targetRow,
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
  const nameCoreCandidate = (accounts = accountsRef, values: Json = {}, bridges: BridgeRefs = { dai: bridge.ref }) => ({
    stage: 'deployed',
    requires: {
      accounts: dependsOn(store, 'identity', accounts),
      ...Object.fromEntries(
        Object.entries(bridges).map(([key, ref]) => [`bridge:${key}`, dependsOn(store, 'identity', ref)]),
      ),
      channel: dependsOn(store, 'identity', channelRef),
    },
    owner,
    initialBeneficiary: owner,
    feeTokenFunder: hex('f', 40),
    depositSubsidies: {},
    seed: { ...fees, sweepGasCeilings },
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
  type Rows = Parameters<typeof forwardingTableCandidate>[1];
  const daiRow = { dai: { ref: bridge.ref, id: 'brg-dai-v1' } };
  const tableCandidate = (rows: Rows = daiRow, values: Json = {}, nameCore = nameCoreRef) =>
    forwardingTableCandidate(store, rows, nameCore, values) as never as ForwardingTableBody & {
      stage: string;
      requires: Requires;
      rows: Record<string, Json>;
    };
  const tableRef = store.addRecord(forwardingTableUnit, 'ftb-v1', tableCandidate());
  return {
    store,
    accountsCandidate,
    accountsRef,
    bridge,
    channelRef,
    nameCoreCandidate,
    nameCoreRef,
    daiRow,
    tableCandidate,
    tableRef,
  };
}

test('the name-core seed holds the fee token, the registration terms and the sweep gas ceilings', () => {
  const seed = { ...fees, sweepGasCeilings };
  const lists = { droppedRegistrationFactories: [] };
  assert.deepEqual(parseNameCoreSeedDocument({ deployment: seed }), { ...seed, ...lists });
  assert.throws(() => parseNameCoreSeedDocument({ deployment: fees }), /missing or unexpected/);
  // A revision recorded before the seed held the ceilings still parses.
  assert.deepEqual(parseNameCoreSeedDocument({ deployment: fees }, { recorded: true }), {
    ...fees,
    sweepGasCeilings: {},
    ...lists,
  });
  assert.throws(
    () => parseNameCoreSeedDocument({ deployment: { ...fees, sweepGasCeilings: { ...sweepGasCeilings, userOp: '1' } } }),
    /unknown SIPA type: userOp/,
  );
  // Every deposit subsidy lists each SIPA factory, so the seed sets the ceiling of each type.
  const { add_passkey: _, ...withoutAddPasskey } = sweepGasCeilings;
  assert.throws(
    () => parseNameCoreSeedDocument({ deployment: { ...fees, sweepGasCeilings: withoutAddPasskey } }),
    /sweep gas ceilings must list add_passkey/,
  );
  // A ceiling of 0 stops the add-passkey subsidy. Deposits and registrations keep theirs.
  const unsubsidized = { ...sweepGasCeilings, add_passkey: '0' };
  assert.deepEqual(parseNameCoreSeedDocument({ deployment: { ...fees, sweepGasCeilings: unsubsidized } }), {
    ...fees,
    sweepGasCeilings: unsubsidized,
    ...lists,
  });
  assert.throws(
    () => parseNameCoreSeedDocument({ deployment: { ...fees, sweepGasCeilings: { ...sweepGasCeilings, deposit: '0' } } }),
    /deposit sweep gas ceiling must be positive/,
  );
  assert.throws(
    () =>
      parseNameCoreSeedDocument({ deployment: { ...fees, sweepGasCeilings: { ...sweepGasCeilings, registration: '0' } } }),
    /registration sweep gas ceiling must be positive/,
  );
  assert.throws(() => parseNameCoreSeedDocument({ deployment: { ...fees, sweepGasCeilings: {} } }), /must list a SIPA type/);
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
  // Sweep fees are per token, so the forwarding table holds them.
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
  assert.deepEqual(Object.keys(moved.record.requires), ['accounts', 'bridge:dai', 'channel']);
  assert.equal(moved.record.requires['bridge:dai']?.pin, 'identity');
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

test('a forwarding-table seed row lists its fees by SIPA type', () => {
  const fees = { sweepTip: '1', beneficiaryFee: '0' };
  const seed = (factories: Json) => ({ beneficiaryRow: 'susds', rows: { susds: { factories } } });
  assert.throws(
    () => parseForwardingTableSeedDocument(seed({ deposit: fees, updateMetadata: fees })),
    /unknown SIPA type: updateMetadata/,
  );
  assert.deepEqual(parseForwardingTableSeedDocument(seed({ deposit: fees })).rows.susds, { factories: { deposit: fees } });
});

test("the forwarding-table beneficiary is the FPC funder of the beneficiary row's bridge", () => {
  const free = { deposit: { sweepTip: '1', beneficiaryFee: '0' } };
  const charged = { deposit: { sweepTip: '1', beneficiaryFee: '5' } };
  const seed = parseForwardingTableSeedDocument({
    beneficiaryRow: 'dai',
    rows: { dai: { factories: charged }, susds: { factories: free } },
  });
  const funder = hex('f', 40);
  assert.equal(
    forwardingTableBeneficiary(seed, { dai: { bridge: { fpcFunder: funder } as BridgeReceipt } }),
    funder.toLowerCase(),
  );
  // The FPC funder converts only its bridge's token, so another row cannot charge a beneficiary fee.
  assert.throws(
    () =>
      parseForwardingTableSeedDocument({
        beneficiaryRow: 'dai',
        rows: { dai: { factories: free }, susds: { factories: charged } },
      }),
    /row susds charges a beneficiary fee, but only the beneficiary row dai can/,
  );
  assert.throws(
    () => parseForwardingTableSeedDocument({ beneficiaryRow: 'usdc', rows: { dai: { factories: free } } }),
    /beneficiaryRow usdc is not a row of the seed/,
  );
  // The seed names a row, not an address.
  assert.throws(
    () => parseForwardingTableSeedDocument({ beneficiary: hex('b', 40), rows: { dai: { factories: free } } }),
    /must contain only beneficiaryRow and rows/,
  );
});

test('a forwarding table keeps its address and gains rows as revisions', () => {
  const f = units();
  // A second token joins the same table.
  const susds = bridgeAt(f.store, 'brg-susds-v1', hex('3', 40));
  const rows = {
    dai: { ref: f.bridge.ref, id: 'brg-dai-v1' },
    susds: { ref: susds.ref, id: 'brg-susds-v1', portal: hex('3', 40), token: hex('4', 40) },
  };
  const grown = publishRevision(f.store, forwardingTableUnit, 'ftb-v1', f.tableCandidate(rows));
  assert.equal(grown.published, true);
  assert.equal(grown.record.requires['bridge:susds']?.id, 'brg-susds-v1');
  // The constructor inputs and the table address are fixed for the ID.
  for (const [field, value] of [
    ['owner', hex('2', 40)],
    ['rollupVersion', '7'],
    ['initialBeneficiary', hex('c', 40)],
    ['table', hex('9', 40)],
  ] as const) {
    assert.throws(
      () => publishRevision(f.store, forwardingTableUnit, 'ftb-v1', f.tableCandidate(rows, { [field]: value })),
      new RegExp(`${field} is fixed for ftb-v1; a new value needs a new forwarding table ID`),
    );
  }
  // The beneficiary can move.
  assert.equal(
    publishRevision(f.store, forwardingTableUnit, 'ftb-v1', f.tableCandidate(rows, { beneficiary: hex('c', 40) })).published,
    true,
  );
  // Each row names its bridge, and the table requires nothing else.
  assert.throws(
    () =>
      publishRevision(
        f.store,
        forwardingTableUnit,
        'ftb-v1',
        f.tableCandidate(rows, { rows: { dai: { ...f.tableCandidate().rows.dai, bridge: 'brg-other' } } }),
      ),
    /a forwarding table requires only the bridges of its rows|is not the bridge of row dai/,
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
  // A new name-core revision needs the table revision that follows it; the operator follows both.
  const core = f.store.addRecord(
    nameCoreUnit,
    'nc-v1',
    f.nameCoreCandidate(f.accountsRef, { contracts: { ...f.nameCoreCandidate().contracts, depositSIPAFactory: hex('9', 40) } }),
    { previous: f.nameCoreRef },
  );
  assert.throws(
    () => resolveOperator(f.store, f.accountsRef, core, f.tableRef, f.channelRef),
    /keys its fees by the factories of another name-core revision/,
  );
  const table = f.store.addRecord(forwardingTableUnit, 'ftb-v1', f.tableCandidate(f.daiRow, {}, core), {
    previous: f.tableRef,
  });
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
    /contract:forwardingTable would move from 0x1{40} to 0x2{40}; every SIPA address commits to the table/,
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

test('a forwarding table keys its fees by the SIPA factories of the exact name-core revision that it follows', () => {
  const f = units();
  const table = f.store.read(f.tableRef.path) as { requires: Requires; rows: Record<string, Json> };
  assert.equal(table.requires.nameCore?.pin, 'exact');
  assert.deepEqual(Object.keys(table.rows.dai!.factories as Json), [sipaFactories.deposit, sipaFactories.registration]);
  const resolved = resolveForwardingTable(f.store, f.nameCoreRef, { dai: f.bridge.ref });
  assert.equal(resolved.requires.nameCore?.pin, 'exact');
  assert.deepEqual(resolved.sipaFactories, sipaFactories);
  // The table rows are name-core's rows: name-core holds the deposit subsidy of each.
  const other = bridgeAt(f.store, 'brg-dai-v2', hex('3', 40));
  assert.throws(
    () => resolveForwardingTable(f.store, f.nameCoreRef, { dai: other.ref }),
    /name-core nc-v1 binds another bridge for row dai than brg-dai-v2/,
  );
  assert.throws(() => resolveForwardingTable(f.store, f.nameCoreRef, { usdc: other.ref }), /differ from the rows of name-core nc-v1/);
  // A table names its name-core.
  const { nameCore: _, ...bridgesOnly } = f.tableCandidate().requires as Json;
  assert.throws(
    () => publishRevision(f.store, forwardingTableUnit, 'ftb-v1', { ...f.tableCandidate(), requires: bridgesOnly } as never),
    /requires\.nameCore must be an exact dependency/,
  );
});

test("a table run lists name-core's factory of each type, and keeps every listed factory with its fees", () => {
  const seed = { deposit: { sweepTip: '1', beneficiaryFee: '0' }, registration: { sweepTip: '2', beneficiaryFee: '0' } };
  const first = targetRow('dai', {}, seed, sipaFactories);
  assert.deepEqual(first, {
    [sipaFactories.deposit]: { sipaType: 'deposit', ...seed.deposit },
    [sipaFactories.registration]: { sipaType: 'registration', ...seed.registration },
  });
  // A rerun lists the same factories again.
  assert.deepEqual(targetRow('dai', first, seed, sipaFactories), first);
  // A new deposit implementation is a new factory: the row adds it with the seed's fees and keeps the earlier one, so
  // the SIPAs of the earlier factory still sweep at their fees.
  const next = { ...sipaFactories, deposit: hex('9', 40).toLowerCase() };
  const fee = { ...seed, deposit: { sweepTip: '3', beneficiaryFee: '0' } };
  const grown = targetRow('dai', first, fee, next);
  assert.deepEqual(grown[sipaFactories.deposit], { sipaType: 'deposit', ...seed.deposit });
  assert.deepEqual(grown[next.deposit], { sipaType: 'deposit', ...fee.deposit });
  // A listed factory keeps its fees, so a new fee for it needs a new table ID.
  assert.throws(() => targetRow('dai', first, fee, sipaFactories), /a listed factory keeps its fees/);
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
