import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { BridgeReceipt } from '../bridge/bridge_receipt.js';
import { readSeedDocument } from '../bridge/parse_bridge_seed.js';
import { root } from '../lib/commands.js';
import { type Requires, publishRevision, requireAnchor } from '../lib/unit_record.js';
import { type AccountsBody, accountsUnit, readAccounts } from '../names/accounts.js';
import {
  namesPlanInputs,
  requirePermanentAccountsContracts,
  requirePermanentContracts,
  reviewNamesPlan,
} from '../names/common.js';
import {
  executorResource,
  nameCoreInputs,
  nameCoreSeed,
  nameCoreUnit,
  parseNameCoreSeedDocument,
  rowResources,
} from '../names/name_core.js';
import {
  type ForwardingTableBody,
  forwardingTableBeneficiary,
  forwardingTableUnit,
  parseForwardingTableSeedDocument,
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
  type Rows = Parameters<typeof forwardingTableCandidate>[1];
  const tableCandidate = (rows: Rows = { dai: { ref: bridge.ref, id: 'brg-dai-v1' } }, values: Json = {}) =>
    forwardingTableCandidate(store, rows, values) as never as ForwardingTableBody & {
      stage: string;
      requires: Requires;
      rows: Record<string, Json>;
    };
  const tableRef = store.addRecord(forwardingTableUnit, 'ftb-v1', tableCandidate());
  const nameCoreCandidate = (accounts = accountsRef, values: Json = {}, table = tableRef) => ({
    stage: 'deployed',
    requires: {
      accounts: dependsOn(store, 'identity', accounts),
      forwardingTable: dependsOn(store, 'exact', table),
      channel: dependsOn(store, 'identity', channelRef),
    },
    owner,
    initialBeneficiary: owner,
    forwardingTable: hex('7', 39) + 'a',
    feeTokenFunder: hex('f', 40),
    depositSubsidies: {},
    seed: fees,
    sipaFactoryGeneration: 0,
    contracts: {
      sipaFactory: hex('0', 39) + '2',
      depositSIPA: hex('0', 39) + '3',
      registrationSIPA: hex('0', 39) + '4',
      addPasskeySIPA: hex('0', 38) + '1e',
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

test('a new name-core on retained pipeline accounts uses the recorded services as its before values', t => {
  const f = units();
  const accounts = readAccounts(f.store, f.accountsRef);
  const seed = { ...fees, sweepGasCeilings };
  const seedFile = path.join(root, 'environments/deployments/seeds/dev/name-cores/nc-next.json');
  const originalExists = fs.existsSync;
  const originalRead = fs.readFileSync;
  t.mock.method(
    fs,
    'existsSync',
    (file: Parameters<typeof existsSync>[0]) => file === seedFile || originalExists(file),
  );
  t.mock.method(fs, 'readFileSync', ((...args: Parameters<typeof readFileSync>) =>
    args[0] === seedFile
      ? Buffer.from(JSON.stringify({ deployment: seed }))
      : originalRead(...args)) as typeof readFileSync);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const document = readSeedDocument('dev', 'example', 'bfc-v1');
  const previous = f.nameCoreCandidate().contracts;
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-name-core-handover-'));
  const environment = { PATH: process.env.PATH, ETH_RPC_URL: process.env.ETH_RPC_URL };
  t.after(() => {
    for (const [key, value] of Object.entries(environment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const responses = {
    [`codehash ${seed.feeTokenAddress}`]: seed.feeTokenCodeHash,
    [`call ${accounts.contracts.nameRegistry} registrationController()(address)`]: previous.registrationController,
    [`call ${accounts.contracts.nameRegistry} resolver()(address)`]: previous.resolver,
  };
  writeFileSync(
    path.join(directory, 'cast'),
    `#!/usr/bin/env node
const responses = ${JSON.stringify(responses)};
const key = process.argv.slice(2, process.argv[2] === 'call' ? 5 : 4).join(' ');
if (!(key in responses)) process.exit(2);
console.log(responses[key]);
`,
    { mode: 0o755 },
  );
  Object.assign(process.env, {
    PATH: `${directory}${path.delimiter}${environment.PATH ?? ''}`,
    ETH_RPC_URL: 'http://127.0.0.1:1',
  });
  const prepared = nameCoreInputs(
    'dev',
    'nc-next',
    'main',
    {
      variables: { accounts: { main: { owner, existing: null } } },
      identity: { kind: accounts.kind, id: accounts.id, anchorSha256: accounts.anchorSha256 },
      selection: { previous: f.accountsRef },
    } as Parameters<typeof nameCoreInputs>[3],
    {
      id: 'ftb-v1',
      variables: { owner },
      rows: {
        dai: { token: seed.feeTokenAddress, portal, intents: { registration: { sweepTip: '1', beneficiaryFee: '0' } } },
      },
    } as unknown as Parameters<typeof nameCoreInputs>[4],
    {
      dai: {
        document,
        variables: { portalCodeHash: hex('1', 64), txAmountCap: document.deployment.txAmountCap },
        fpcFunder: hex('a', 40),
      },
    } as unknown as Parameters<typeof nameCoreInputs>[5],
    f.store,
  );
  assert.equal(prepared.variables.previousRegistrationController, previous.registrationController.toLowerCase());
  assert.equal(prepared.variables.previousResolver, previous.resolver.toLowerCase());
});

test('the name-core seed holds the fee token, the registration terms and the sweep gas ceilings', () => {
  const seed = { ...fees, sweepGasCeilings };
  assert.deepEqual(parseNameCoreSeedDocument({ deployment: seed }), seed);
  assert.throws(() => parseNameCoreSeedDocument({ deployment: fees }), /missing or unexpected/);
  // A revision recorded before the seed held the ceilings still parses.
  assert.deepEqual(parseNameCoreSeedDocument({ deployment: fees }, { recorded: true }), { ...fees, sweepGasCeilings: {} });
  assert.throws(
    () => parseNameCoreSeedDocument({ deployment: { ...fees, sweepGasCeilings: { ...sweepGasCeilings, userOp: '1' } } }),
    /unknown intent: userOp/,
  );
  // A ceiling of 0 stops the add-passkey subsidy. Deposits and registrations keep theirs.
  const unsubsidized = { ...sweepGasCeilings, add_passkey: '0' };
  assert.deepEqual(parseNameCoreSeedDocument({ deployment: { ...fees, sweepGasCeilings: unsubsidized } }), {
    ...fees,
    sweepGasCeilings: unsubsidized,
  });
  assert.throws(
    () => parseNameCoreSeedDocument({ deployment: { ...fees, sweepGasCeilings: { deposit: '0' } } }),
    /deposit sweep gas ceiling must be positive/,
  );
  assert.throws(
    () => parseNameCoreSeedDocument({ deployment: { ...fees, sweepGasCeilings: { registration: '0' } } }),
    /registration sweep gas ceiling must be positive/,
  );
  assert.throws(() => parseNameCoreSeedDocument({ deployment: { ...fees, sweepGasCeilings: {} } }), /must list an intent/);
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

test('a name-core recorded with UserOpSIPA, before the add-passkey SIPA and the sweep gas ceilings, still parses', () => {
  const f = units();
  const { addPasskeySIPA: _, ...current } = f.nameCoreCandidate().contracts as Json;
  const contracts = { ...current, userOpSIPA: hex('0', 38) + '1d' };
  const recorded = publishRevision(f.store, nameCoreUnit, 'nc-v1', f.nameCoreCandidate(f.accountsRef, { contracts, seed: fees }));
  assert.equal(recorded.published, true);
  assert.equal(recorded.record.contracts.addPasskeySIPA, undefined);
  assert.equal(recorded.record.contracts.userOpSIPA, hex('0', 38) + '1d');
  assert.deepEqual(nameCoreSeed(recorded.record).sweepGasCeilings, {});
});

test('name-core stays on its accounts and initial beneficiary, and follows its forwarding table', () => {
  const f = units();
  const moved = publishRevision(
    f.store,
    nameCoreUnit,
    'nc-v1',
    f.nameCoreCandidate(f.accountsRef, { contracts: { ...f.nameCoreCandidate().contracts, depositSIPA: hex('3', 40) } }),
  );
  assert.equal(moved.published, true);
  assert.deepEqual(Object.keys(moved.record.requires), ['accounts', 'forwardingTable', 'channel']);
  assert.equal(moved.record.requires.forwardingTable?.pin, 'exact');
  // A new table revision, for example a new row, is a new name-core revision under the same ID.
  const susds = bridgeAt(f.store, 'brg-susds-v1', hex('3', 40));
  const grown = f.store.addRecord(
    forwardingTableUnit,
    'ftb-v1',
    f.tableCandidate({ dai: { ref: f.bridge.ref, id: 'brg-dai-v1' }, susds: { ref: susds.ref, id: 'brg-susds-v1', portal: hex('3', 40), token: hex('4', 40) } }),
    { previous: f.tableRef },
  );
  assert.equal(
    publishRevision(f.store, nameCoreUnit, 'nc-v1', f.nameCoreCandidate(f.accountsRef, { depositSubsidies: { susds: hex('6', 40) } }, grown)).published,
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
  // A revision from before the forwarding table names the bridge its SIPAs served; it still parses.
  const legacy = f.store.addRecord(
    nameCoreUnit,
    'nc-v0',
    f.nameCoreCandidate(f.accountsRef, {
      requires: { accounts: dependsOn(f.store, 'identity', f.accountsRef), bridge: dependsOn(f.store, 'identity', f.bridge.ref) },
      portal,
    }),
  );
  assert.equal(f.store.read(legacy.path).id, 'nc-v0');
});

test('a forwarding-table row cannot list the retired metadata update intent', () => {
  const fees = { sweepTip: '1', beneficiaryFee: '0' };
  const seed = (intents: Json) => ({ beneficiaryRow: 'susds', rows: { susds: { intents } } });
  assert.throws(
    () => parseForwardingTableSeedDocument(seed({ deposit: fees, updateMetadata: fees })),
    /unknown intent: updateMetadata/,
  );
  assert.deepEqual(parseForwardingTableSeedDocument(seed({ deposit: fees })).rows.susds, { intents: { deposit: fees } });
});

test("the forwarding-table beneficiary is the FPC funder of the beneficiary row's bridge", () => {
  const free = { deposit: { sweepTip: '1', beneficiaryFee: '0' } };
  const charged = { deposit: { sweepTip: '1', beneficiaryFee: '5' } };
  const seed = parseForwardingTableSeedDocument({
    beneficiaryRow: 'dai',
    rows: { dai: { intents: charged }, susds: { intents: free } },
  });
  const funder = hex('f', 40);
  assert.equal(
    forwardingTableBeneficiary(seed, { dai: { bridge: { fpcFunder: funder } as BridgeReceipt } }),
    funder.toLowerCase(),
  );
  // The FPC funder converts only its bridge's token, so another row cannot charge a beneficiary fee.
  assert.throws(
    () => parseForwardingTableSeedDocument({ beneficiaryRow: 'dai', rows: { dai: { intents: free }, susds: { intents: charged } } }),
    /row susds charges a beneficiary fee, but only the beneficiary row dai can/,
  );
  assert.throws(
    () => parseForwardingTableSeedDocument({ beneficiaryRow: 'usdc', rows: { dai: { intents: free } } }),
    /beneficiaryRow usdc is not a row of the seed/,
  );
  // The seed names a row, not an address.
  assert.throws(
    () => parseForwardingTableSeedDocument({ beneficiary: hex('b', 40), rows: { dai: { intents: free } } }),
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
  const next = bridgeAt(f.store, 'brg-dai-v2', hex('8', 40));
  const table = f.store.addRecord(
    forwardingTableUnit,
    'ftb-v1',
    f.tableCandidate({ dai: { ref: next.ref, id: 'brg-dai-v2', portal: hex('8', 40) } }),
    { previous: f.tableRef },
  );
  // Name-core follows the table revision first; the operator follows both.
  assert.throws(
    () => resolveOperator(f.store, f.accountsRef, f.nameCoreRef, table, f.channelRef),
    /name-core serves another forwarding-table revision/,
  );
  const core = f.store.addRecord(nameCoreUnit, 'nc-v1', f.nameCoreCandidate(f.accountsRef, {}, table), {
    previous: f.nameCoreRef,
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
  assert.match(row, /contracts\.sipaFactory\.address,\n    \[\],\n  \]/);
  assert.match(
    row,
    /resource "call" "setSweepGasCeiling_dai_registration" \{\n  target = contracts\.depositSubsidy_dai\n  method = "setSweepGasCeiling"\n  args = \[2, "810000"\]/,
  );
  assert.match(
    row,
    /getter = "\$sweepGasCeilings"\n  args = \[1\]\n  before = var\.previousSweepGasCeiling_dai_deposit\n  equals = "290000"/,
  );
});

test('a ceiling of 0 sets the deposit subsidy to pay nothing for its intent', () => {
  const row = rowResources('dai', {
    portal: portal,
    portalCodeHash: hex('1', 64),
    token: hex('5', 40),
    priceFeed: hex('c', 40),
    priceFeedCodeHash: hex('c', 64),
    config: ['1', '2', '3'],
    sweepGasCeilings: { ...sweepGasCeilings, add_passkey: '0' },
  });
  // A subsidy that has a ceiling for the intent gets 0, and a new subsidy keeps 0.
  assert.match(
    row,
    /resource "call" "setSweepGasCeiling_dai_add_passkey" \{\n  target = contracts\.depositSubsidy_dai\n  method = "setSweepGasCeiling"\n  args = \[4, "0"\]/,
  );
  assert.match(
    row,
    /getter = "\$sweepGasCeilings"\n  args = \[4\]\n  before = var\.previousSweepGasCeiling_dai_add_passkey\n  equals = "0"/,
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
      JSON.stringify({ setResolver: resolver, setDepositConfig_dai: ['1', '2', '3'], setSweepGasCeiling_dai_deposit: '290000' }),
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

    // Name-core has one sweep-gas-ceiling call for each row and intent.
    const ceiling = (actual: string) => ({
      id: 'call:setSweepGasCeiling_dai_deposit',
      action: 'conflict',
      address: hex('A', 40),
      observation: { bindingChecks: [{ observed: 'other', actual }] },
    });
    namesPlanInputs(['name-core', planFile(directory, [ceiling('290000')]), recorded, out]);
    assert.equal(readFileSync(out, 'utf8'), 'previousSweepGasCeiling_dai_deposit = "290000"\n');
    fresh();
    // A ceiling the owner changed by hand is not the recorded value.
    assert.throws(
      () => namesPlanInputs(['name-core', planFile(directory, [ceiling('300000')]), recorded, out]),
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
    // A bless repoints its intent from the implementation the receipt recorded.
    fresh();
    const implementation = (hex('0', 39) + '3').toLowerCase();
    writeFileSync(recorded, JSON.stringify({ blessDepositSIPA: implementation }));
    namesPlanInputs(['name-core', planFile(directory, [{ ...repoint(implementation), id: 'call:blessDepositSIPA' }]), recorded, out]);
    assert.equal(readFileSync(out, 'utf8'), `previousDepositSIPA = "${implementation}"\n`);
    fresh();
    assert.throws(
      () => namesPlanInputs(['name-core', planFile(directory, [{ ...repoint(hex('9', 40)), id: 'call:blessDepositSIPA' }]), recorded, out]),
      /changed outside the deployer/,
    );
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
