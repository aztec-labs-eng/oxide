import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { type BridgeReceipt, bridgeUnit, readBridge, requireBridgeFactory } from '../bridge/bridge_receipt.js';
import { expectedL2Token, verifyCheckpointedL2Token } from '../bridge/check_checkpointed_l2_token.js';
import { type BridgeSeed, parseSeed, plainSeed } from '../bridge/parse_bridge_seed.js';
import { predictPortalAddress, predictVerifiedPortalAddress } from '../bridge/prepare_bridge_inputs.js';
import { type TokenImmutables } from '../bridge/token_immutables.js';
import { verifyPublishedVerification } from '../bridge/verification.js';
import { type BridgeFactoryRecord, bridgeFactoryUnit } from '../bridge_factory/bridge_factory_receipt.js';
import { deploymentAztecNode } from '../lib/aztec_node.js';
import {
  address,
  cleanCommit,
  output,
  parseJson,
  record,
  requireValue,
  root,
  run,
  stringField,
} from '../lib/commands.js';
import { type ChainIdentity, deployEnvironment, environmentChain } from '../lib/environment.js';
import { registryL2 } from '../lib/l2.js';
import { pcr0Hash } from '../lib/release_schema.js';
import { type CatalogRef } from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';
import {
  type Candidate,
  type Current,
  type Requires,
  type Store,
  type UnitSpec,
  dependency,
  parseRevisionRef,
  planRevision,
  publishRevision,
  readCurrent,
  readRecord,
  readRequired,
  requireCurrentRevision,
  s3Store,
  sameIdentity,
} from '../lib/unit_record.js';
import { type FleetReceipt, fleetUnit } from '../tee/fleet_record.js';
import { type HostRelease, parseHostRelease } from '../tee/host_release.js';
import { deletedEntryValues } from './entry_diff.js';

type Json = Record<string, unknown>;

// Oxide composes bridge deployments. zk.money composes the app deployments, which Oxide composed before the split.
export const deploymentTypes = ['oxide-bridge'] as const;
export type DeploymentType = (typeof deploymentTypes)[number];

// The fields of one bridge of a deployment: its Portal, its token and the periphery bound to that Portal. A bridge
// from before the split also lists its gadgets, which zk.money deploys now: the FPC funder, the withdrawal executors
// and their subsidies, and the deposit subsidy of its row. Those fields pass through unchecked.
export type BridgeFields = {
  // The key of the bridge in the deployment's root; absent on a deployment of one unkeyed bridge.
  key?: string;
  bridgeId: string;
  deployedAtBlock: string;
  token: string;
  underlying: string;
  // The runtime code hash of the underlying token, from the bridge seed.
  underlyingCodeHash: string;
  portal: string;
  // The runtime code hash of the Portal, from its creation proof.
  portalCodeHash: string;
  l2Token: string;
  l2TokenImmutables: TokenImmutables;
  proverSubsidy: string;
  firstProverProofSubmitter: string;
  frozenNotesRefundVerifier: string;
  frozenDepositsRefundVerifier: string;
  unprocessedDepositRefundVerifier: string;
  frozenNotesRefundVkSha256: string;
  frozenDepositsRefundVkSha256: string;
  unprocessedDepositRefundVkSha256: string;
  // Only a verified bridge has it: the VerifiedPortalFactory that deployed its Portal, and the L2 contracts that
  // authorize a deposit at the Portal. A wallet asks ZkPassportCredentials for a credential of `policyId`, and then
  // asks DepositAuth for an authorization in `tier`, up to `depositLimit`.
  verification?: {
    portalFactory: string;
    depositAuth: string;
    credentials: string;
    policyId: number;
    tier: number;
    depositLimit: string;
  };
};

// A deployment: its bridges and the fields they share, which are the bridge factory, its L2 and the fleet that serves
// it.
export type Entry = {
  deploymentId: string;
  deploymentType: DeploymentType;
  warnings: string[];
  gitSha: string;
  deployedAt: string;
  updatedAt: string;
  chainId: string;
  rollupVersion: string;
  teeRegistry: string;
  portalFactory: string;
  // The PortalFactory owner: the `portalOwner` of the deployment root, which deploys each Portal and owns the
  // periphery of each bridge.
  portalOwner: string;
  certManager: string;
  nitroValidator: string;
  pcr0: string;
  enclaveUrl: string;
  bridges: BridgeFields[];
};

// The fields of a schema 4 entry that moved into its one bridge.
const bridgeFieldNames = [
  'bridgeId',
  'deployedAtBlock',
  'token',
  'underlying',
  'portal',
  'l2Token',
  'fpcFunder',
  'fpcBeneficiary',
  'fpcBeneficiarySalt',
  'proverSubsidy',
  'withdrawalSubsidy',
  'plainWithdrawalExecutor',
  'firstProverProofSubmitter',
  'frozenNotesRefundVerifier',
  'frozenDepositsRefundVerifier',
  'unprocessedDepositRefundVerifier',
  'frozenNotesRefundVkSha256',
  'frozenDepositsRefundVkSha256',
  'unprocessedDepositRefundVkSha256',
  'depositSubsidy',
] as const;

// A schema 4 entry has one bridge, with its fields at the top level. Schema 5 lists the bridges.
export function upgradeEntry<T extends Json>(value: T): T {
  if (Array.isArray(value.bridges)) return value;
  const bridge = Object.fromEntries(bridgeFieldNames.filter(name => name in value).map(name => [name, value[name]]));
  const rest = Object.fromEntries(Object.entries(value).filter(([name]) => !(bridgeFieldNames as readonly string[]).includes(name)));
  return { ...rest, bridges: [bridge] } as unknown as T;
}

// One bridge of a request: one unkeyed bridge under the role `bridge`, or each bridge of the root's keys under
// `bridge:<key>`.
export type RequestBridge = { key: string | null; ref: CatalogRef };

export type ComposeRequest = {
  deploymentId: string;
  deploymentType: DeploymentType;
  bridges: RequestBridge[];
  fleet: CatalogRef;
};

export type BridgeRecords = { key: string | null; ref: CatalogRef; bridge: BridgeReceipt; seed: BridgeSeed };

export type Records = {
  request: ComposeRequest;
  environment: string;
  bridges: BridgeRecords[];
  bridgeFactory: BridgeFactoryRecord;
  chain: ChainIdentity;
  fleetId: string;
  fleet: FleetReceipt;
  host: HostRelease;
};

function equalHex(actual: unknown, expected: unknown): boolean {
  return String(actual).toLowerCase() === String(expected).toLowerCase();
}

// The key of a bridge in the root: 1 to 12 lowercase letters or digits.
const bridgeKeyPattern = /^[a-z0-9]{1,12}$/;

export function requestRole(bridge: { key: string | null }): string {
  return bridge.key === null ? 'bridge' : `bridge:${bridge.key}`;
}

export type ComposeRefs = {
  bridge?: unknown;
  bridges?: Record<string, unknown>;
  fleet: unknown;
};

// A deployment is composed from a fleet and either one unkeyed bridge or the bridges of its root keys.
export function parseRequest(deploymentId: string, type: string, refs: ComposeRefs, environment: string): ComposeRequest {
  parseUnitId('entry', deploymentId, 'deployment ID');
  requireValue(
    (deploymentTypes as readonly string[]).includes(type),
    `unknown deployment type: ${type}; Oxide composes only oxide-bridge deployments`,
  );
  requireValue(
    (refs.bridge === undefined) !== (refs.bridges === undefined),
    'oxide-bridge takes one bridge or the bridges of its keys, and a fleet',
  );
  const bridges: (RequestBridge & { id: string })[] = refs.bridges
    ? Object.entries(refs.bridges)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, ref]) => {
          requireValue(bridgeKeyPattern.test(key), `invalid bridge key: ${key}`);
          return { key, ...parseRevisionRef(ref, environment, 'bridge') };
        })
    : [{ key: null, ...parseRevisionRef(refs.bridge, environment, 'bridge') }];
  requireValue(bridges.length > 0, 'a deployment has at least one bridge');
  const fleet = parseRevisionRef(refs.fleet, environment, 'fleet');
  const ids = [deploymentId, ...bridges.map(item => item.id), fleet.id];
  requireValue(new Set(ids).size === ids.length, 'unit IDs must be distinct across kinds');
  return {
    deploymentId,
    deploymentType: type as DeploymentType,
    bridges: bridges.map(({ key, ref }) => ({ key, ref })),
    fleet: fleet.ref,
  };
}

// Checks 1 to 6: everything that reads only catalog records. Each record's parser checks that it is on the
// environment's chain.
export function resolveRecords(request: ComposeRequest, store: Store): Records {
  const environment = store.environment;
  const chain = environmentChain(environment);
  const bridges: BridgeRecords[] = request.bridges.map(({ key, ref }) => {
    const bridge = readBridge(store, ref);
    requireCurrentRevision(store, bridgeUnit, bridge.id, ref, `bridge ${bridge.id} reference is not its current revision`);
    return { key, ref, bridge, seed: parseSeed(store.fetch(bridge.seed)) };
  });
  const ids = bridges.map(item => item.bridge.id);
  requireValue(new Set(ids).size === ids.length, 'a deployment names a bridge twice');
  const portals = bridges.map(item => item.bridge.portal.toLowerCase());
  requireValue(new Set(portals).size === portals.length, 'two bridges of a deployment have the same Portal');

  // Every Portal and token is bound to the one bridge factory's TeeRegistry and PortalFactory.
  const first = bridges[0]!.bridge;
  const bridgeFactory = readRequired(store, bridgeFactoryUnit, first.requires, 'bridgeFactory');
  for (const { bridge } of bridges) {
    requireValue(
      sameIdentity(bridge.requires.bridgeFactory, first.requires.bridgeFactory),
      `bridge ${bridge.id} is on another bridge factory than ${first.id}`,
    );
    requireBridgeFactory(bridge, bridgeFactory);
  }

  const fleet = readRecord(store, fleetUnit, request.fleet);
  const fleetId = fleet.id;
  // The fleet depends on the bridge factory by identity, as the bridges do: any revision of the factory serves.
  requireValue(
    sameIdentity(fleet.requires.bridgeFactory, first.requires.bridgeFactory),
    'fleet serves another bridge factory than the bridges',
  );
  requireCurrentRevision(
    store,
    fleetUnit,
    fleetId,
    request.fleet,
    "fleet reference is not the fleet's current revision",
  );
  const host = parseHostRelease(store.fetch(fleet.host), environment);
  // The TeeRegistry accepts only enclaves with the bridge factory's PCR0.
  requireValue(
    equalHex(host.measurements.PCR0, bridgeFactory.pcr0),
    'fleet host release PCR0 differs from the bridge factory PCR0',
  );
  const services = fleet.outputs.services;
  stringField(services.router_url, 'fleet router URL', /^https:\/\/[^/@]+$/);
  for (const name of ['registrar', 'router'] as const) {
    const image = record(store.fetch(fleet.services[name]), `${name} record`);
    requireValue(
      image.service === name && image.image === services[`${name}_image`],
      `${name} record differs from the image the fleet applied`,
    );
  }
  return { request, environment, bridges, bridgeFactory, chain, fleetId, fleet, host };
}

export type LiveState = { warnings: string[] };

export type EntryMeta = { gitSha: string; deployedAt: string; updatedAt: string };

function bridgeFields(item: BridgeRecords): BridgeFields {
  const { bridge, seed, key } = item;
  return {
    ...(key === null ? {} : { key }),
    bridgeId: bridge.id,
    deployedAtBlock: bridge.portalDeployment.blockNumber,
    token: seed.underlyingAddress,
    underlying: seed.underlyingAddress,
    underlyingCodeHash: seed.underlyingCodeHash,
    portal: bridge.portal,
    portalCodeHash: bridge.portalDeployment.codeHash,
    l2Token: bridge.token,
    l2TokenImmutables: bridge.l2Deployment.immutables,
    proverSubsidy: bridge.proverSubsidy,
    firstProverProofSubmitter: bridge.firstProverProofSubmitter,
    frozenNotesRefundVerifier: bridge.frozenNotesRefundVerifier,
    frozenDepositsRefundVerifier: bridge.frozenDepositsRefundVerifier,
    unprocessedDepositRefundVerifier: bridge.unprocessedDepositRefundVerifier,
    frozenNotesRefundVkSha256: bridge.frozenNotesRefundVkSha256,
    frozenDepositsRefundVkSha256: bridge.frozenDepositsRefundVkSha256,
    unprocessedDepositRefundVkSha256: bridge.unprocessedDepositRefundVkSha256,
    ...(bridge.verification && {
      verification: {
        portalFactory: bridge.portalFactory,
        depositAuth: bridge.verification.depositAuth.address,
        credentials: bridge.verification.credentials.address,
        policyId: bridge.verification.policyId,
        tier: bridge.verification.tier,
        depositLimit: bridge.verification.depositLimit,
      },
    }),
  };
}

// Parses the records into the type's full list of fields.
export function buildEntry(records: Records, live: LiveState, meta: EntryMeta): Entry {
  const { bridges, bridgeFactory, fleet, host } = records;
  const first = bridges[0]!.bridge;
  const services = record(record(fleet.outputs, 'fleet outputs').services, 'fleet service outputs');
  return {
    deploymentId: records.request.deploymentId,
    deploymentType: records.request.deploymentType,
    warnings: [...live.warnings].sort(),
    gitSha: meta.gitSha,
    deployedAt: meta.deployedAt,
    updatedAt: meta.updatedAt,
    chainId: String(first.l1ChainId),
    rollupVersion: first.rollupVersion,
    teeRegistry: bridgeFactory.teeRegistry,
    portalFactory: bridgeFactory.portalFactory,
    portalOwner: bridgeFactory.owner,
    certManager: bridgeFactory.certManager,
    nitroValidator: bridgeFactory.nitroValidator,
    pcr0: host.measurements.PCR0.toLowerCase(),
    // Clients read this URL from the public entry.
    enclaveUrl: new URL('/rpc', stringField(services.router_url, 'fleet router URL')).href,
    bridges: bridges.map(bridgeFields),
  };
}

// The fields the composer relies on; the rest of a stored entry is compared as written. An entry stored before
// schema 5 is read in the schema 5 shape. The catalog also holds the app deployments that Oxide composed before the
// split; the next composition of one of their IDs is a bridge revision of it.
function parseStoredEntry(value: unknown, id: string): Entry {
  const entry = upgradeEntry(record(value, 'entry'));
  requireValue(
    (entry.deploymentType === 'oxide-bridge' || entry.deploymentType === 'oxide-app') &&
      entry.deploymentId === id &&
      typeof entry.deployedAt === 'string' &&
      Array.isArray(entry.warnings) &&
      Array.isArray(entry.bridges) &&
      entry.bridges.length > 0,
    'entry is not a composed deployment entry',
  );
  for (const bridge of entry.bridges as unknown[]) {
    const fields = record(bridge, 'entry bridge');
    stringField(fields.bridgeId, 'entry bridge ID');
    stringField(fields.portal, 'entry Portal', address);
  }
  return entry as unknown as Entry;
}

type EntryBody = Json & { entry: Entry };

// The bridge roles of a deployment's requires.
function bridgeRoles(requires: Requires): string[] {
  return Object.keys(requires).filter(role => role === 'bridge' || role.startsWith('bridge:'));
}

// The record wraps the public entry as `entry`, so the optional publisher adds only a label and no catalog path
// reaches the public files. A deployment ID stays on the bridges it was first composed with. Bridges can join a
// deployment of keyed bridges but never leave it, so a Portal that moves needs a new deployment ID. Everything else,
// such as a new fleet, is a revision. A deployment of one unkeyed bridge is anchored on it; a deployment of keyed
// bridges is anchored on none of them, so that a bridge can join it, and planEntry keeps each bridge that it listed.
// An app deployment from before the split is anchored on its accounts, and its bridge revisions keep that anchor.
export const entryUnit: UnitSpec<EntryBody> = {
  kind: 'entry',
  stages: ['composed'],
  anchoredBy: requires => (requires.accounts ? ['accounts'] : requires.bridge ? ['bridge'] : []),
  fixed: () => ({}),
  // Provenance and timestamps alone publish nothing.
  facts: ({ entry: { gitSha: _gitSha, deployedAt: _deployedAt, updatedAt: _updatedAt, ...facts } }) => facts,
  parseBody: (r, { id }) => ({ ...r, entry: parseStoredEntry(r.entry, id) }),
};

// What the entry pins: the exact revision of every unit it composes.
function entryRequires(records: Records): Requires {
  return {
    ...Object.fromEntries(records.bridges.map(item => [requestRole(item), dependency('exact', item.ref, item.bridge)])),
    fleet: dependency('exact', records.request.fleet, records.fleet),
  };
}

export type EntryPlan = { current?: Current<EntryBody>; candidate: Candidate<EntryBody>; changed: boolean };

// Plans the entry's next revision. It is published only when a field other than provenance changes or a pinned
// revision moves.
export function planEntry(store: Store, records: Records, entry: Entry): EntryPlan {
  const id = records.request.deploymentId;
  const current = readCurrent(store, entryUnit, id);
  const requires = entryRequires(records);
  if (current) {
    // The bridge revision of an app deployment from before the split keeps the accounts that anchor its ID. zk.money
    // composes the app half of that deployment now.
    const { accounts } = current.record.requires;
    if (accounts) requires.accounts = accounts;
    // Users hold notes of every bridge a deployment listed, so a bridge cannot leave it or move under its key. A
    // new bridge for a key is a new deployment.
    for (const role of bridgeRoles(current.record.requires)) {
      requireValue(
        sameIdentity(current.record.requires[role], requires[role]),
        `${current.record.requires[role]!.id} is fixed for ${id} as ${role}; a new bridge for it needs a new deployment ID`,
      );
    }
  } else {
    requireValue(
      !entry.warnings.some(warning => warning.startsWith('portal-frozen')),
      'a Portal is frozen; a new deployment that can only refund is not published',
    );
  }
  const candidate: Candidate<EntryBody> = { stage: 'composed', requires, entry };
  const { value } = planRevision(store, entryUnit, id, candidate, entryOptions(current));
  return { current, candidate, changed: value !== undefined };
}

// The first revision's deployment time stays; the current entry must be the one the plan read.
function entryOptions(current: Current<EntryBody> | undefined) {
  return {
    expected: current?.ref ?? null,
    carry: (stored: Current<EntryBody>, next: Candidate<EntryBody>) => ({
      ...next,
      entry: { ...next.entry, deployedAt: stored.record.entry.deployedAt },
    }),
  };
}

export function publishEntry(store: Store, plan: EntryPlan) {
  return publishRevision(
    store,
    entryUnit,
    plan.candidate.entry.deploymentId,
    plan.candidate,
    entryOptions(plan.current),
  );
}

function cast(rpc: string, args: string[]): string {
  return run('cast', [...args, '--rpc-url', rpc]).stdout.trim();
}

function call(rpc: string, contract: string, signature: string, args: string[] = []): string {
  return cast(rpc, ['call', contract, signature, ...args]);
}

function requireEqual(actual: string, expected: unknown, name: string): void {
  requireValue(equalHex(actual, expected), `${name} differs: ${actual} is not ${String(expected)}`);
}

function terraformOutputs(values: Json): Json {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value }]));
}

// The first token of a `cast call` result: cast appends a scientific form to large numbers.
function value(output: string): string {
  return output.split(' ')[0]!;
}

// Checks 7 to 9 for one bridge: its Portal, its periphery, its token and its warnings.
async function liveBridge(
  records: Records,
  item: BridgeRecords,
  rpc: string,
  node: ReturnType<typeof deploymentAztecNode>,
  warnings: string[],
): Promise<void> {
  const { bridgeFactory, chain } = records;
  const { bridge, seed } = item;
  requireValue(cast(rpc, ['chain-id']) === String(bridge.l1ChainId), 'L1 RPC chain differs from bridge receipt');
  requireEqual(cast(rpc, ['block', '0', '--field', 'hash']), bridge.l1GenesisHash, 'L1 genesis');
  const portal = bridge.portal;
  // The bridge's L2 is the rollup the Registry knows for its version.
  const l2 = registryL2(chain.registryAddress, bridge.rollupVersion, rpc);
  requireEqual(l2.rollup, bridge.rollup, 'Registry rollup for the bridge rollup version');
  // The bridge factory's contracts run the code it recorded.
  const { teeRegistry } = bridgeFactory;
  requireEqual(
    cast(rpc, ['codehash', teeRegistry]),
    bridgeFactory.teeRegistryDeployment.codeHash,
    'TeeRegistry code hash',
  );
  const portalFactory = bridge.portalFactory;
  const verification = bridge.verification;
  requireEqual(
    cast(rpc, ['codehash', portalFactory]),
    verification ? verification.portalFactoryDeployment.codeHash : bridgeFactory.portalFactoryDeployment.codeHash,
    'PortalFactory code hash',
  );
  // The PortalFactory creates the Portal at the address it predicts for the underlying token and the caps, so code
  // at that address is the Portal of this factory. A VerifiedPortalFactory predicts it for the underlying token, the
  // cap and the DepositAuth, and it binds the TeeRegistry and the refund verifiers of the bridge factory.
  let terms: [string, unknown, string][];
  if (verification) {
    requireEqual(
      predictVerifiedPortalAddress(portalFactory, seed.underlyingAddress, bridge.txAmountCap, verification, rpc),
      portal,
      'predicted Portal',
    );
    for (const [signature, expected, name] of [
      ['owner()(address)', bridgeFactory.owner, 'VerifiedPortalFactory owner'],
      ['TEE_REGISTRY()(address)', teeRegistry, 'VerifiedPortalFactory TeeRegistry'],
      ['REGISTRY()(address)', chain.registryAddress, 'VerifiedPortalFactory Registry'],
      ['ROLLUP_VERSION()(uint256)', bridge.rollupVersion, 'VerifiedPortalFactory rollup version'],
      ['FROZEN_NOTES_REFUND_VERIFIER()(address)', bridge.frozenNotesRefundVerifier, 'factory frozen-notes verifier'],
      [
        'FROZEN_DEPOSITS_REFUND_VERIFIER()(address)',
        bridge.frozenDepositsRefundVerifier,
        'factory frozen-deposit verifier',
      ],
      [
        'UNPROCESSED_DEPOSIT_REFUND_VERIFIER()(address)',
        bridge.unprocessedDepositRefundVerifier,
        'factory unprocessed-deposit verifier',
      ],
    ] as [string, unknown, string][])
      requireEqual(value(call(rpc, portalFactory, signature)), expected, name);
    terms = [['DEPOSIT_AUTH()(bytes32)', verification.depositAuth.address, 'Portal DepositAuth']];
  } else {
    const caps = plainSeed(seed);
    requireEqual(predictPortalAddress(portalFactory, seed.underlyingAddress, caps, rpc), portal, 'predicted Portal');
    terms = [
      ['RATE()(uint256)', caps.rate, 'Portal rate'],
      ['GLOBAL_LIMIT()(uint256)', caps.globalLimit, 'Portal global limit'],
    ];
  }
  requireEqual(cast(rpc, ['codehash', portal]), bridge.portalDeployment.codeHash, 'Portal code hash');
  for (const [signature, expected, name] of [
    ['TEE_REGISTRY()(address)', teeRegistry, 'Portal TeeRegistry'],
    ['L2_TOKEN()(bytes32)', bridge.token, 'Portal L2 token'],
    ['UNDERLYING()(address)', seed.underlyingAddress, 'Portal underlying'],
    ['REGISTRY()(address)', chain.registryAddress, 'Portal Registry'],
    ['ROLLUP()(address)', l2.rollup, 'Portal Rollup'],
    ['INBOX()(address)', l2.inbox, 'Portal Inbox'],
    ['OUTBOX()(address)', l2.outbox, 'Portal Outbox'],
    ['ROLLUP_VERSION()(uint256)', bridge.rollupVersion, 'Portal rollup version'],
    ['FROZEN_NOTES_REFUND_VERIFIER()(address)', bridge.frozenNotesRefundVerifier, 'frozen-notes verifier'],
    ['FROZEN_DEPOSITS_REFUND_VERIFIER()(address)', bridge.frozenDepositsRefundVerifier, 'frozen-deposit verifier'],
    [
      'UNPROCESSED_DEPOSIT_REFUND_VERIFIER()(address)',
      bridge.unprocessedDepositRefundVerifier,
      'unprocessed-deposit verifier',
    ],
    ['TX_AMOUNT_CAP()(uint128)', bridge.txAmountCap, 'Portal transaction amount cap'],
    ...terms,
  ] as [string, unknown, string][])
    requireEqual(value(call(rpc, portal, signature)), expected, name);
  // The prover subsidy this bridge revision names runs the code it recorded and points at this Portal.
  requireEqual(
    cast(rpc, ['codehash', bridge.proverSubsidy]),
    bridge.peripheryDeployment.proverSubsidy.codeHash,
    'ProverSubsidy code hash',
  );
  requireEqual(call(rpc, bridge.proverSubsidy, 'PORTAL()(address)'), portal, 'ProverSubsidy PORTAL');
  await verifyCheckpointedL2Token(node, expectedL2Token(bridge));
  // The L2 contracts of a verified bridge are published at the checkpointed tip as the bridge recorded them.
  if (verification)
    requireValue(
      await verifyPublishedVerification(node, verification),
      `the L2 contracts of verified bridge ${bridge.id} are not published at the checkpointed tip`,
    );

  if (call(rpc, portal, '$frozen()(bool)') === 'true') warnings.push(`portal-frozen:${bridge.id}`);
  const canonical = call(rpc, chain.registryAddress, 'getCanonicalRollup()(address)');
  if (!equalHex(canonical, bridge.rollup) && !warnings.includes('rollup-not-canonical')) warnings.push('rollup-not-canonical');
}

// The bridge factory's TeeRegistry accepts only the enclaves that the fleet runs, and they are not in debug mode.
async function liveFleet(records: Records, rpc: string): Promise<void> {
  const { bridgeFactory, host, fleet } = records;
  const { teeRegistry } = bridgeFactory;
  const hostPcr0Hash = pcr0Hash(host.measurements.PCR0);
  requireEqual(hostPcr0Hash, bridgeFactory.pcr0Hash, 'bridge factory PCR0 hash');
  requireEqual(call(rpc, teeRegistry, 'PCR0_HASH()(bytes32)'), hostPcr0Hash, 'TeeRegistry PCR0 hash');

  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-compose-fleet-'));
  try {
    const outputs = record(fleet.outputs, 'fleet outputs');
    for (const stage of ['services', 'releases'] as const) {
      writeFileSync(
        path.join(directory, `${stage}-outputs.json`),
        JSON.stringify(terraformOutputs(record(outputs[stage], `fleet ${stage} outputs`))),
      );
    }
    run('bash', [path.join(root, 'deployer/bash/tee/verify_tee_fleet.sh'), records.fleetId, directory], {
      inherit: true,
    });
    const readiness = record(
      parseJson(readFileSync(path.join(directory, 'readiness.json')), 'fleet readiness'),
      'fleet readiness',
    );
    requireValue(
      readiness.ready === true && readiness.hostReleaseId === host.hostReleaseId,
      'no READY host from this host release',
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function liveChecks(records: Records): Promise<LiveState> {
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const node = deploymentAztecNode(stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL'));
  const warnings: string[] = [];
  for (const item of records.bridges) await liveBridge(records, item, rpc, node, warnings);
  await liveFleet(records, rpc);
  return { warnings };
}

function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

export function entryPlanSha256(entry: Entry): string {
  const { gitSha: _gitSha, deployedAt: _deployedAt, updatedAt: _updatedAt, ...facts } = entry;
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex');
}

const refFlags = { '--bridge': 'bridge', '--bridges': 'bridges', '--fleet': 'fleet' } as const;

const composeUsage =
  'usage: compose_deployment plan|publish DEPLOYMENT_ID oxide-bridge OUT_DIR BUCKET --fleet FLEET_REF ' +
  '{--bridge BRIDGE_REF | --bridges BRIDGE_REFS_JSON}';

const composeOperations = { s3Store, cleanCommit, liveChecks };

export async function composeDeployment(args: string[], operations = composeOperations): Promise<void> {
  const [mode, deploymentId, type, directory, bucket, ...flags] = args;
  requireValue((mode === 'plan' || mode === 'publish') && deploymentId && type && directory && bucket, composeUsage);
  const files: Partial<Record<(typeof refFlags)[keyof typeof refFlags], string>> = {};
  for (let index = 0; index < flags.length; index += 2) {
    const name = refFlags[flags[index] as keyof typeof refFlags];
    const file = flags[index + 1];
    requireValue(name && file && !(name in files), composeUsage);
    files[name] = file;
  }
  const read = (file: string | undefined) => (file === undefined ? undefined : parseJson(readFileSync(file), file));
  const environment = deployEnvironment().name;
  requireValue(files.fleet, composeUsage);
  const request = parseRequest(
    deploymentId,
    type,
    {
      bridge: read(files.bridge),
      bridges: files.bridges === undefined ? undefined : record(read(files.bridges), 'bridge references'),
      fleet: read(files.fleet),
    },
    environment,
  );
  const gitSha = mode === 'publish' ? operations.cleanCommit() : output('git', ['rev-parse', 'HEAD']);
  const store = operations.s3Store(bucket, environment);
  const records = resolveRecords(request, store);
  const live = await operations.liveChecks(records);
  const now = new Date().toISOString();
  const entry = buildEntry(records, live, { gitSha, deployedAt: now, updatedAt: now });
  const plan = planEntry(store, records, entry);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeJson(path.join(directory, 'request.json'), request);
  const planSha256 = entryPlanSha256(entry);
  writeFileSync(path.join(directory, 'entry-plan.sha256'), `${planSha256}\n`, { mode: 0o600 });
  if (mode === 'publish' && process.env.EXPECTED_ENTRY_PLAN_SHA256) {
    requireValue(
      planSha256 === process.env.EXPECTED_ENTRY_PLAN_SHA256,
      'entry facts changed after the composition plan; review the new plan before publishing',
    );
  }
  if (!plan.changed) {
    writeJson(path.join(directory, 'entry.json'), plan.current!.record.entry);
    if (mode === 'publish') writeJson(path.join(directory, 'entry-ref.json'), plan.current!.ref);
    console.log(`Deployment ${deploymentId} is unchanged; nothing to publish`);
    return;
  }
  if (mode === 'plan') {
    writeJson(
      path.join(directory, 'entry.json'),
      plan.current ? { ...entry, deployedAt: plan.current.record.entry.deployedAt } : entry,
    );
    console.log(
      `Deployment ${deploymentId} would publish a ${plan.current ? 'new revision' : 'first entry'}` +
        ` (${entry.deploymentType}, warnings: ${entry.warnings.join(', ') || 'none'})`,
    );
    if (plan.current) {
      const deleted = deletedEntryValues(plan.current.record.entry, entry);
      console.log(
        Object.keys(deleted).length
          ? `The revision overwrites or removes these values:\n${JSON.stringify(deleted, null, 2)}`
          : 'The revision only adds values',
      );
    }
    return;
  }
  // The composer is the only writer of these paths; the pointer write fails if another run moved it meanwhile.
  const { ref, record: published } = publishEntry(store, plan);
  writeJson(path.join(directory, 'entry.json'), published.entry);
  writeJson(path.join(directory, 'entry-ref.json'), ref);
  console.log(JSON.stringify(ref, null, 2));
}
