import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  BaseError,
  ContractFunctionRevertedError,
  type Address,
  type Hex,
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  type ForwardingTableReceipt,
  forwardingTableBridge,
  readForwardingTable,
} from '../forwarding_table/forwarding_table.js';
import { type ChannelReceipt, channelUnit } from '../channel/channel_record.js';
import { parameterPath, resolve } from '../lib/aws_param_helpers.js';
import { address, bytes32, cleanCommit, parseJson, record, requireValue, run, stringField } from '../lib/commands.js';
import { deployEnvironment, requireSameL2, resolverGatewayCapacity } from '../lib/environment.js';
import { aztecNodeUrlParameter } from '../lib/l2.js';
import {
  type CatalogRef,
  catalogPath,
  fetchCatalogBytes,
  fetchCatalogJson,
  parseCatalogRef,
  publishCatalogJson,
} from '../lib/s3_catalog_store.js';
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
  requireSatisfied,
  s3Store,
  sameRef,
  unitDirectory,
} from '../lib/unit_record.js';
import { type AccountsReceipt, readAccounts } from '../names/accounts.js';
import { readJson, resolverOperator, writeJson } from '../names/common.js';
import {
  type NameCoreReceipt,
  nameCoreBridges,
  nameCoreSipaFactories,
  nameCoreTableRows,
  readNameCore,
  resolverPins,
} from '../names/name_core.js';
import { checkOperatorRuntime } from './check_operator_runtime.js';
import { waitForReceipt } from '../lib/l1_receipt.js';

type Json = Record<string, unknown>;

export type OperatorEntry = { publicKey: { x: string; y: string }; l2Address: string; url: string; forwardingTable: string };
export type OperatorBody = Json & { operator: string; entry: OperatorEntry };
export type OperatorReceipt = UnitRecord<OperatorBody>;

function parseEntry(value: unknown): OperatorEntry {
  const e = record(value, 'operator entry');
  const key = record(e.publicKey, 'operator public key');
  return {
    publicKey: {
      x: stringField(key.x, 'public key x', /^(0|[1-9][0-9]*)$/),
      y: stringField(key.y, 'public key y', /^(0|[1-9][0-9]*)$/),
    },
    l2Address: stringField(e.l2Address, 'operator L2 address', bytes32).toLowerCase(),
    url: stringField(e.url, 'operator gateway URL', /^https:\/\/[^@]+$/),
    // Revisions from before the forwarding table name the Portal in the same entry slot.
    forwardingTable: stringField(e.forwardingTable ?? e.oxidePortal, 'operator forwarding table', address).toLowerCase(),
  };
}

// A resolver operator: its keys, its entry in the accounts' AccountMetadataRegistry, and the gateway and watcher
// that serve it. Users' records name the operator address, so the operator and its accounts fix the ID. Everything it
// serves (name-core, forwarding table, channel) can move under the same ID: each move repoints the entry or the
// watcher. Revisions from before the forwarding table require a bridge in its place; they still parse.
export const operatorUnit: UnitSpec<OperatorBody> = {
  kind: 'operator',
  stages: ['deployed'],
  anchoredBy: ['accounts'],
  fixed: body => ({ operator: body.operator }),
  facts: ({ sourceCommit: _commit, plans: _plans, observed: _observed, entryTxHash: _tx, ...facts }) => facts,
  parseBody: (r, { requires }) => {
    requireDependency(requires, 'accounts', 'accounts', 'identity');
    requireDependency(requires, 'nameCore', 'nameCore', 'exact');
    if (requires.bridge) requireDependency(requires, 'bridge', 'bridge', 'identity');
    else requireDependency(requires, 'forwardingTable', 'forwardingTable', 'identity');
    requireDependency(requires, 'channel', 'channel', 'identity');
    return {
      ...r,
      operator: stringField(r.operator, 'operator address', address),
      entry: parseEntry(r.entry),
    };
  },
};

export function readOperator(store: Store, ref: unknown): OperatorReceipt {
  return readRecord(store, operatorUnit, ref);
}

/** The CCIP-Read URL template an operator registers for its gateway. */
export function operatorGatewayUrl(publicUrl: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/{sender}/{data}.json`;
}

type Resolved = {
  accounts: AccountsReceipt;
  nameCore: NameCoreReceipt;
  forwardingTable: ForwardingTableReceipt;
  channel: ChannelReceipt;
  requires: Requires;
};

// The operator serves the forwarding table that its name-core's SIPA factories pin. The channel must be on the table's
// L2.
export function resolveOperator(
  store: Store,
  accountsRef: CatalogRef,
  nameCoreRef: CatalogRef,
  forwardingTableRef: CatalogRef,
  channelRef: CatalogRef,
): Resolved {
  const accounts = readAccounts(store, accountsRef);
  const nameCore = readNameCore(store, nameCoreRef);
  requireSatisfied(nameCore.requires.accounts, accountsRef, accounts, 'name-core is bound to other accounts');
  const forwardingTable = readForwardingTable(store, forwardingTableRef);
  requireSatisfied(
    nameCore.requires.forwardingTable,
    forwardingTableRef,
    forwardingTable,
    'the SIPA factories of name-core pin another forwarding table',
  );
  const channel = readRecord(store, channelUnit, channelRef) as ChannelReceipt;
  requireSameL2(channel, forwardingTableBridge(store, forwardingTable), 'channel is on another L2 than the forwarding table');
  // The name-core's deposit subsidies pay only the sweeps its channel's executor relays.
  if (nameCore.requires.channel)
    requireSatisfied(nameCore.requires.channel, channelRef, channel, 'name-core is bound to another channel');
  return {
    accounts,
    nameCore,
    forwardingTable,
    channel,
    requires: {
      accounts: dependency('identity', accountsRef, accounts),
      nameCore: dependency('exact', nameCoreRef, nameCore),
      // The entry names the table, which is fixed for its ID. The operator follows the exact name-core revision, and
      // the table that its factories pin.
      forwardingTable: dependency('identity', forwardingTableRef, forwardingTable),
      channel: dependency('identity', channelRef, channel),
    },
  };
}

function refFile(file: string, environment: string, kind: 'accounts' | 'nameCore' | 'forwardingTable' | 'channel'): CatalogRef {
  return parseRevisionRef(parseJson(readFileSync(file), file), environment, kind).ref;
}

// prepare_operator ACCOUNTS_REF NAME_CORE_REF FORWARDING_TABLE_REF CHANNEL_REF BUCKET ENVIRONMENT OPERATOR_ID
// OUTPUT_DIR [--runtime-only]
export function prepareOperator(args: string[]): void {
  const [accountsFile, nameCoreFile, tableFile, channelFile, bucket, environment, id, directory, flag, ...extra] = args;
  requireValue(
    accountsFile &&
      nameCoreFile &&
      tableFile &&
      channelFile &&
      bucket &&
      environment &&
      id &&
      directory &&
      extra.length === 0 &&
      (flag === undefined || flag === '--runtime-only'),
    'usage: prepare_operator ACCOUNTS_REF NAME_CORE_REF FORWARDING_TABLE_REF CHANNEL_REF BUCKET ENVIRONMENT ' +
      'OPERATOR_ID OUTPUT_DIR [--runtime-only]',
  );
  const runtimeOnly = flag === '--runtime-only';
  parseUnitId('operator', id);
  const store = s3Store(bucket, environment);
  const refs = {
    accounts: refFile(accountsFile, environment, 'accounts'),
    nameCore: refFile(nameCoreFile, environment, 'nameCore'),
    forwardingTable: refFile(tableFile, environment, 'forwardingTable'),
    channel: refFile(channelFile, environment, 'channel'),
  };
  const resolved = resolveOperator(store, refs.accounts, refs.nameCore, refs.forwardingTable, refs.channel);
  const { forwardingTable, nameCore, accounts, channel } = resolved;
  const operator = resolverOperator(environment);
  const current = readCurrent(store, operatorUnit, id);
  // A runtime update changes the image or runtime of a deployed operator; its entry stays.
  requireValue(!runtimeOnly || current, 'a runtime update needs a deployed operator');
  // It keeps the entry, so it cannot serve a table that the entry does not name.
  requireValue(
    !runtimeOnly || current!.record.entry.forwardingTable.toLowerCase() === forwardingTable.table.toLowerCase(),
    'the forwarding table moved; run the operator stage',
  );
  requireAnchor(operatorUnit, current, { operator } as OperatorBody, resolved.requires);
  // The gateway refuses lookups from the earlier Resolver, which the ENS record still names until ens_cutover.
  const previousResolver = current && readNameCore(store, current.record.requires.nameCore!.ref).contracts.resolver;
  if (previousResolver && previousResolver !== nameCore.contracts.resolver)
    console.log(
      `::warning::The gateway moves from Resolver ${previousResolver} to ${nameCore.contracts.resolver}. ENS ` +
        'resolution fails until you publish the deployment manifest and run ens_cutover.',
    );
  const region = stringField(process.env.AWS_REGION, 'AWS_REGION');
  const bridges = Object.values(nameCoreBridges(store, nameCore));
  // A new watcher database starts scanning where the first deposits on a row's Portal can begin. An existing database
  // never rewinds its cursor, so a later bridge does not move it.
  const scanFloor = Math.min(...bridges.map(bridge => Number(bridge.portalDeployment.blockNumber)));
  requireValue(Number.isSafeInteger(scanFloor), 'invalid watcher scan floor');
  const tableRows = nameCoreTableRows(nameCore);
  const rows = Object.values(tableRows);
  const capacity = resolverGatewayCapacity(environment);
  const majorVersion = stringField(process.env.MAJOR_VERSION, 'MAJOR_VERSION');
  requireValue(/^[1-9][0-9]*$/.test(majorVersion), 'MAJOR_VERSION must be a positive integer');
  writeJson(path.join(directory, 'runtime.tfvars.json'), {
    aws_region: region,
    aztec_node_url_parameter: aztecNodeUrlParameter(environment, forwardingTable.rollupVersion),
    sdn_url_parameter: parameterPath(environment, undefined, 'RESOLVER_SDN_URL'),
    alarm_topic_arn: stringField(process.env.RESOLVER_ALARM_TOPIC_ARN, 'RESOLVER_ALARM_TOPIC_ARN'),
    deposit_token_addresses: rows.map(row => row.token),
    deposit_subsidies: Object.fromEntries(
      Object.entries(nameCore.depositSubsidies).map(([key, subsidy]) => [tableRows[key]!.token, subsidy]),
    ),
    watcher_scan_floor_block: scanFloor,
    // The watcher reads the SIPA contracts of earlier generations from the environment manifest, so it can sweep the
    // addresses that they issued.
    deployment_manifest_url: `https://${deployEnvironment(environment).domain}/v${majorVersion}/${environment}/releases.json`,
    // bootstrap_resolver_db.sh creates this schema; keep it equal to the runtime root's default.
    db_schema: 'resolver',
    // A provisioned concurrency that the profile leaves out keeps the runtime root's default.
    gateway_reserved_concurrency: capacity.reservedConcurrency,
    gateway_provisioned_concurrency: capacity.provisionedConcurrency,
  });
  writeJson(path.join(directory, 'contracts.json'), {
    nameRegistryAddress: accounts.contracts.nameRegistry,
    resolverAddress: nameCore.contracts.resolver,
    depositSIPAFactoryAddress: nameCoreSipaFactories(nameCore).deposit,
  });
  writeJson(path.join(directory, 'channel.json'), channel);
  writeJson(path.join(directory, 'operator-selection.json'), {
    ...refs,
    requires: resolved.requires,
    operator,
    sourceCommit: cleanCommit(),
    previous: current?.ref ?? null,
    runtimeOnly,
  });
  console.log(JSON.stringify({ operator, forwardingTable: forwardingTable.table, nameCore: refs.nameCore }, null, 2));
}

// The foundation needs only the environment and the operator id: its Terraform variables, the database bootstrap
// schema, and the backend. It runs before the accounts, name-core and channel exist.
// prepare_foundation ENVIRONMENT OPERATOR_ID OUTPUT_DIR
export function prepareFoundation(args: string[]): void {
  const [environment, id, directory, ...extra] = args;
  requireValue(environment && id && directory && extra.length === 0, 'usage: prepare_foundation ENVIRONMENT OPERATOR_ID OUTPUT_DIR');
  parseUnitId('operator', id);
  const profile = deployEnvironment(environment);
  const capacity = resolverGatewayCapacity(environment);
  writeJson(path.join(directory, 'foundation.tfvars.json'), {
    aws_region: stringField(process.env.AWS_REGION, 'AWS_REGION'),
    zone_id: profile.hostedZoneId,
    public_domain: `${id}.${profile.domain}`,
    origin_domain: `origin-${id}.${profile.domain}`,
    alarm_topic_arn: stringField(process.env.RESOLVER_ALARM_TOPIC_ARN, 'RESOLVER_ALARM_TOPIC_ARN'),
    // A throttle that the profile leaves out keeps the foundation root's default.
    api_rate_limit: capacity.apiRateLimit,
    api_burst_limit: capacity.apiBurstLimit,
  });
  // bootstrap_resolver_db.sh creates this schema; keep it equal to the runtime root's default.
  writeJson(path.join(directory, 'db-bootstrap.json'), { db_schema: 'resolver' });
  console.log(JSON.stringify({ operatorId: id, publicDomain: `${id}.${profile.domain}` }, null, 2));
}

// The image job publishes the resolver image record; the operator job reads it back into the files
// publish_operator expects, after checking that it was built from this checkout for this operator.
// read_operator_image IMAGE_REF_JSON BUCKET ENVIRONMENT OPERATOR_ID OUTPUT_DIR
export function readOperatorImage(args: string[]): void {
  const [refFile, bucket, environment, id, directory, ...extra] = args;
  requireValue(
    refFile && bucket && environment && id && directory && extra.length === 0,
    'usage: read_operator_image IMAGE_REF_JSON BUCKET ENVIRONMENT OPERATOR_ID OUTPUT_DIR',
  );
  parseUnitId('operator', id);
  const ref = parseCatalogRef(readJson(refFile, 'resolver image reference'), environment, `${unitDirectory('operator', id)}/image/`);
  const imageRecord = record(fetchCatalogJson(bucket, ref), 'resolver image record');
  requireValue(
    imageRecord.environment === environment &&
      imageRecord.operatorId === id &&
      JSON.stringify(imageRecord.resolverPin) === JSON.stringify(resolverPins()),
    'resolver image record is not for this operator or these verifier pins',
  );
  const image = record(imageRecord.image, 'resolver image');
  const digest = stringField(image.digest, 'resolver image digest', imageDigestPattern);
  const sourceCommit = cleanCommit();
  const push = findImagePush(bucket, environment, id, digest, sourceCommit);
  writeJson(path.join(directory, 'resolver-image.json'), { ...image, sourceCommit });
  writeJson(path.join(directory, 'image-ref.json'), ref);
  console.log(JSON.stringify({ image: image.image, ref, push }, null, 2));
}

const metadataAbi = parseAbi([
  'struct K1Point { uint256 x; uint256 y; }',
  'struct ResolverOperator { K1Point publicKey; bytes32 l2Address; string url; address oxidePortal; }',
  'error AccountMetadataRegistry__ResolverOperatorNotFound(address resolverOperator)',
  'function getResolverOperator(address resolverOperator) view returns (ResolverOperator)',
  'function setResolverOperator(ResolverOperator entry)',
]);

const emptyEntry: OperatorEntry = {
  publicKey: { x: '0', y: '0' },
  l2Address: `0x${'0'.repeat(64)}`,
  url: '',
  forwardingTable: `0x${'0'.repeat(40)}`,
};

function isMissingOperator(error: unknown, operator: Address): boolean {
  const revert = error instanceof BaseError ? error.walk(cause => cause instanceof ContractFunctionRevertedError) : null;
  const missingOperator = revert instanceof ContractFunctionRevertedError ? revert.data?.args?.[0] : undefined;
  return (
    revert instanceof ContractFunctionRevertedError &&
    revert.data?.errorName === 'AccountMetadataRegistry__ResolverOperatorNotFound' &&
    typeof missingOperator === 'string' &&
    missingOperator.toLowerCase() === operator.toLowerCase()
  );
}

function sameEntry(a: OperatorEntry, b: OperatorEntry): boolean {
  return (
    a.publicKey.x === b.publicKey.x &&
    a.publicKey.y === b.publicKey.y &&
    a.l2Address.toLowerCase() === b.l2Address.toLowerCase() &&
    a.url === b.url &&
    a.forwardingTable.toLowerCase() === b.forwardingTable.toLowerCase()
  );
}

function terraformOutputs(file: string): Json {
  const raw = readJson(file, file);
  return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, record(value, `${key} output`).value]));
}

function circuitPublicKey(): { x: string; y: string } {
  const key = stringField(process.env.RESOLVER_PRIVATE_KEY, 'RESOLVER_PRIVATE_KEY', bytes32) as Hex;
  const raw = privateKeyToAccount(key).publicKey.slice(4);
  return { x: BigInt(`0x${raw.slice(0, 64)}`).toString(), y: BigInt(`0x${raw.slice(64)}`).toString() };
}

// set_operator_entry OUTPUT_DIR BUCKET ENVIRONMENT OPERATOR_ID: points the operator's entry at the gateway, the
// watcher's L2 account and the forwarding table. Only the operator key can write the entry, and the users' records
// name the operator, so the run writes its entry whatever the entry holds, also an entry that an earlier pipeline
// wrote. It keeps the entry it replaced as `previous` in operator-entry.json.
export async function setOperatorEntry(args: string[]): Promise<void> {
  const [directory, bucket, environment, id, ...extra] = args;
  requireValue(
    directory && bucket && environment && id && extra.length === 0,
    'usage: set_operator_entry OUTPUT_DIR BUCKET ENVIRONMENT OPERATOR_ID',
  );
  const selection = readJson(path.join(directory, 'operator-selection.json'), 'operator selection');
  const store = s3Store(bucket, environment);
  const resolved = resolveOperator(
    store,
    parseRevisionRef(selection.accounts, environment, 'accounts').ref,
    parseRevisionRef(selection.nameCore, environment, 'nameCore').ref,
    parseRevisionRef(selection.forwardingTable, environment, 'forwardingTable').ref,
    parseRevisionRef(selection.channel, environment, 'channel').ref,
  );
  const runtime = terraformOutputs(path.join(directory, 'resolver-runtime.json'));
  const watcher = readJson(path.join(directory, 'watcher-account.json'), 'watcher account');
  const target: OperatorEntry = {
    publicKey: circuitPublicKey(),
    l2Address: stringField(watcher.account, 'watcher L2 account', bytes32).toLowerCase(),
    url: operatorGatewayUrl(stringField(runtime.public_url, 'public gateway URL', /^https:\/\/[^@]+$/)),
    forwardingTable: resolved.forwardingTable.table.toLowerCase(),
  };
  const metadata = resolved.accounts.contracts.accountMetadataRegistry.toLowerCase() as Address;
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const client = createPublicClient({ transport: http(rpc) });
  const operator = stringField(selection.operator, 'operator', address).toLowerCase() as Address;
  const read = async (): Promise<OperatorEntry> => {
    let live;
    try {
      live = await client.readContract({
        address: metadata,
        abi: metadataAbi,
        functionName: 'getResolverOperator',
        args: [operator],
      });
    } catch (error) {
      if (isMissingOperator(error, operator)) return emptyEntry;
      throw error;
    }
    return {
      publicKey: { x: live.publicKey.x.toString(), y: live.publicKey.y.toString() },
      l2Address: live.l2Address.toLowerCase(),
      url: live.url,
      forwardingTable: live.oxidePortal.toLowerCase(),
    };
  };
  const live = await read();
  let txHash: string | null = null;
  if (!sameEntry(live, target)) {
    console.error(`Replacing the operator entry ${JSON.stringify(live)}`);
    const account = privateKeyToAccount(
      stringField(process.env.OPERATOR_PRIVATE_KEY, 'OPERATOR_PRIVATE_KEY', bytes32) as Hex,
    );
    requireValue(account.address.toLowerCase() === operator, 'OPERATOR_PRIVATE_KEY is not the operator');
    const chainId = await client.getChainId();
    const chain = {
      id: chainId,
      name: `chain-${chainId}`,
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [rpc] } },
    };
    const entry = {
      publicKey: { x: BigInt(target.publicKey.x), y: BigInt(target.publicKey.y) },
      l2Address: target.l2Address as Hex,
      url: target.url,
      oxidePortal: target.forwardingTable as Address,
    };
    await client.simulateContract({ account, address: metadata, abi: metadataAbi, functionName: 'setResolverOperator', args: [entry] });
    const hash = await createWalletClient({ account, chain, transport: http(rpc) }).writeContract({
      address: metadata,
      abi: metadataAbi,
      functionName: 'setResolverOperator',
      args: [entry],
      chain,
      account,
    });
    const receipt = await waitForReceipt(client, hash);
    requireValue(receipt.status === 'success', `setResolverOperator failed: ${hash}`);
    txHash = hash;
    requireValue(sameEntry(await read(), target), 'the operator entry did not update');
  }
  writeJson(path.join(directory, 'operator-entry.json'), { entry: target, txHash, previous: live });
  console.log(JSON.stringify({ entry: target, txHash }, null, 2));
}

function bootstrapPrefix(environment: string, id: string): string {
  return catalogPath(environment, `${unitDirectory('operator', id)}/bootstrap/`);
}

function stateKey(environment: string, id: string, root: 'foundation' | 'runtime'): string {
  return `resolver/${environment}/${id}/${root}/terraform.tfstate`;
}

// `terraform output -json` omits null outputs, so a retired bootstrap host has no entry at all.
function bootstrapRetired(foundation: Json): boolean {
  return (foundation.bootstrap_instance_id ?? null) === null;
}

function secretVersion(arn: string): string {
  return run('aws', [
    'secretsmanager',
    'get-secret-value',
    '--secret-id',
    arn,
    '--query',
    'VersionId',
    '--output',
    'text',
    '--no-cli-pager',
  ]).stdout.trim();
}

function bootstrapRef(bucket: string, environment: string, id: string, foundation: Json): CatalogRef {
  return bootstrapRecord(bucket, environment, id, foundation).ref;
}

function bootstrapRecord(
  bucket: string,
  environment: string,
  id: string,
  foundation: Json,
): { ref: CatalogRef; receipt: Json } {
  const prefix = bootstrapPrefix(environment, id);
  const listing = record(
    parseJson(
      run('aws', [
        's3api',
        'list-objects-v2',
        '--bucket',
        bucket,
        '--prefix',
        prefix,
        '--region',
        deployEnvironment().region,
        '--output',
        'json',
        '--no-cli-pager',
      ]).stdout,
      'bootstrap receipts',
    ),
    'bootstrap receipts',
  );
  requireValue(listing.IsTruncated !== true, 'too many bootstrap receipts');
  const secretArn = String(record(foundation.secret_arns, 'secret ARNs')['db-app']);
  const version = secretVersion(secretArn);
  const selected = (Array.isArray(listing.Contents) ? listing.Contents : [])
    .map(value => String(record(value, 'bootstrap object').Key))
    .filter(key => new RegExp(`^${prefix}[a-f0-9]{64}\\.json$`).test(key))
    .map(key => {
      const ref = { path: key, sha256: key.slice(prefix.length, -5) };
      return { ref, receipt: record(fetchCatalogJson(bucket, ref), 'bootstrap receipt') };
    })
    .filter(
      ({ receipt }) =>
        receipt.environment === environment &&
        receipt.operatorId === id &&
        receipt.migrationVerified === true &&
        receipt.stateKey === stateKey(environment, id, 'foundation') &&
        receipt.dbIdentifier === foundation.db_identifier &&
        receipt.dbAppSecretArn === secretArn &&
        receipt.dbAppSecretVersion === version &&
        bootstrapRetired(foundation),
    );
  requireValue(selected.length === 1, 'operator has no unique bootstrap receipt for the current DB credential version');
  return selected[0]!;
}

// The foundation's Terraform plans are published by the job that applies them; a plan reference file is absent when
// that step did not run (the ensure step defers to the bootstrap when a host is active).
function foundationPlanRef(environment: string, id: string, bucket: string, kind: string): CatalogRef | undefined {
  const directory = process.env.NAMES_PLAN_DIR;
  if (!directory) return undefined;
  const file = path.join(directory, `foundation-${kind}-plan-ref.json`);
  if (!existsSync(file)) return undefined;
  const ref = parseCatalogRef(
    readJson(file, `foundation ${kind} plan reference`),
    environment,
    `${unitDirectory('operator', id)}/plans/foundation-${kind}/`,
  );
  fetchCatalogBytes(bucket, ref);
  return ref;
}

// verify_operator_bootstrap BUCKET ENVIRONMENT OPERATOR_ID FOUNDATION_OUTPUT_JSON
export function verifyOperatorBootstrap(args: string[]): void {
  const [bucket, environment, id, foundationFile, ...extra] = args;
  requireValue(
    bucket && environment && id && foundationFile && extra.length === 0,
    'usage: verify_operator_bootstrap BUCKET ENVIRONMENT OPERATOR_ID FOUNDATION_OUTPUT_JSON',
  );
  const foundation = terraformOutputs(foundationFile);
  requireValue(
    foundation.environment === environment && foundation.operator_id === id,
    'foundation namespace differs from the operator',
  );
  console.log(JSON.stringify(bootstrapRef(bucket, environment, id, foundation), null, 2));
}

// publish_operator_bootstrap FOUNDATION_OUTPUT_JSON BUCKET ENVIRONMENT OPERATOR_ID INSTANCE_ID SSM_COMMAND_ID
export function publishOperatorBootstrap(args: string[]): void {
  const [foundationFile, bucket, environment, id, instanceId, commandId, ...extra] = args;
  requireValue(
    foundationFile && bucket && environment && id && instanceId && commandId && extra.length === 0,
    'usage: publish_operator_bootstrap FOUNDATION_OUTPUT_JSON BUCKET ENVIRONMENT OPERATOR_ID INSTANCE_ID SSM_COMMAND_ID',
  );
  requireValue(/^i-[a-f0-9]+$/.test(instanceId) && /^[a-f0-9-]{36}$/.test(commandId), 'invalid migration SSM evidence');
  const foundation = terraformOutputs(foundationFile);
  requireValue(
    foundation.environment === environment && foundation.operator_id === id && bootstrapRetired(foundation),
    'bootstrap host is not retired',
  );
  const invocation = record(
    parseJson(
      run('aws', [
        'ssm',
        'get-command-invocation',
        '--command-id',
        commandId,
        '--instance-id',
        instanceId,
        '--output',
        'json',
        '--no-cli-pager',
      ]).stdout,
      'migration SSM command',
    ),
    'migration SSM command',
  );
  requireValue(
    invocation.Status === 'Success' &&
      String(invocation.StandardOutputContent).includes('resolver application role and schema verified'),
    'database migration command did not verify the schema',
  );
  const secretArn = String(record(foundation.secret_arns, 'secret ARNs')['db-app']);
  const secretValue = record(
    parseJson(
      run('aws', ['secretsmanager', 'get-secret-value', '--secret-id', secretArn, '--output', 'json', '--no-cli-pager'])
        .stdout,
      'db-app secret response',
    ),
    'db-app secret response',
  );
  const credential = record(
    parseJson(stringField(secretValue.SecretString, 'db-app secret value'), 'db-app credential'),
    'db-app credential',
  );
  requireValue(
    typeof credential.username === 'string' &&
      credential.username.length > 0 &&
      typeof credential.password === 'string' &&
      credential.password.length > 0,
    'database application credential is missing',
  );
  const value = {
    environment,
    operatorId: id,
    stateKey: stateKey(environment, id, 'foundation'),
    dbIdentifier: foundation.db_identifier,
    dbAppSecretArn: secretArn,
    dbAppSecretVersion: stringField(secretValue.VersionId, 'db-app secret version'),
    migrationInstanceId: instanceId,
    migrationCommandId: commandId,
    migrationVerified: true,
    plans: Object.fromEntries(
      (['ensure', 'bootstrap', 'retire'] as const)
        .map(kind => [kind, foundationPlanRef(environment, id, bucket, kind)])
        .filter(([, ref]) => ref !== undefined),
    ),
  };
  console.log(JSON.stringify(publishCatalogJson(bucket, environment, `${unitDirectory('operator', id)}/bootstrap`, value), null, 2));
}

const imageDigestPattern = /^sha256:[a-f0-9]{64}$/;

// The identity of a published resolver image is what runs: the pinned URI, its digest and the verifier pins.
// Two builds of the same bytes produce the same record and the same reference, so an operator whose image did not
// change keeps its revision. Who built it, when, and under which ECR tag is evidence beside it (a push note).
export function operatorImageRecord(environment: string, id: string, image: Json, resolverPin: unknown): Json {
  const digest = stringField(image.digest, 'resolver image digest', imageDigestPattern);
  const uri = stringField(image.image, 'resolver image URI');
  requireValue(uri.endsWith(`@${digest}`), 'resolver image URI is not pinned by its digest');
  return {
    environment,
    operatorId: id,
    image: { image: uri, digest, configDigest: image.configDigest ?? null },
    resolverPin,
    proofSmoke: 'linux/amd64 passed',
  };
}

function imagePushDirectory(id: string): string {
  return `${unitDirectory('operator', id)}/image-pushes`;
}

// publish_operator_image IMAGE_JSON BUCKET ENVIRONMENT OPERATOR_ID OUTPUT_REF
export function publishOperatorImage(args: string[]): void {
  const [imageFile, bucket, environment, id, outputFile, ...extra] = args;
  requireValue(
    imageFile && bucket && environment && id && outputFile && extra.length === 0,
    'usage: publish_operator_image IMAGE_JSON BUCKET ENVIRONMENT OPERATOR_ID OUTPUT_REF',
  );
  const image = readJson(imageFile, 'resolver image');
  const sourceCommit = cleanCommit();
  requireValue(image.sourceCommit === sourceCommit, 'resolver image was not built from this checkout');
  const value = operatorImageRecord(environment, id, image, resolverPins());
  const ref = publishCatalogJson(bucket, environment, `${unitDirectory('operator', id)}/image`, value);
  const push = publishCatalogJson(bucket, environment, imagePushDirectory(id), {
    environment,
    operatorId: id,
    image: ref,
    digest: record(value.image, 'image').digest,
    sourceCommit,
    tag: image.tag ?? null,
    imageId: image.imageId ?? null,
    localId: image.localId ?? null,
    pushedAt: new Date().toISOString(),
  });
  writeJson(outputFile, ref);
  console.log(JSON.stringify({ image: ref, push }, null, 2));
}

// The push note that proves this checkout built the digest a record names.
function findImagePush(bucket: string, environment: string, id: string, digest: string, sourceCommit: string): CatalogRef {
  const store = s3Store(bucket, environment);
  const prefix = `${imagePushDirectory(id)}/`;
  for (const key of store.list(prefix)) {
    const sha256 = /\/([a-f0-9]{64})\.json$/.exec(key)?.[1];
    if (!sha256) continue;
    const ref = parseCatalogRef({ path: catalogPath(environment, key), sha256 }, environment, prefix);
    const push = record(store.fetch(ref), 'resolver image push');
    if (push.digest === digest && push.sourceCommit === sourceCommit && push.operatorId === id) return ref;
  }
  throw new Error(`no push of ${digest} from ${sourceCommit} for ${id}`);
}

function secretEvidence(environment: string, arns: Json): Json {
  const versions = Object.fromEntries(
    Object.entries(arns).map(([name, arn]) => {
      const current = secretVersion(String(arn));
      requireValue(current && current !== 'None', `${name} secret has no current version`);
      return [name, current];
    }),
  );
  // The operator signs its entry with the resolver operator keystore, which falls back to the name owner's.
  const keystore = resolve(environment, undefined, ['RESOLVER_OPERATOR_KEYSTORE_JSON']).get(
    'RESOLVER_OPERATOR_KEYSTORE_JSON',
  );
  requireValue(keystore?.secret, 'resolver operator keystore is missing');
  return { ...versions, 'resolver-operator-keystore': secretVersion(keystore.path) };
}

// publish_operator OUTPUT_DIR BUCKET ENVIRONMENT OPERATOR_ID
export async function publishOperator(args: string[]): Promise<void> {
  const [directory, bucket, environment, id, ...extra] = args;
  requireValue(
    directory && bucket && environment && id && extra.length === 0,
    'usage: publish_operator OUTPUT_DIR BUCKET ENVIRONMENT OPERATOR_ID',
  );
  const selection = readJson(path.join(directory, 'operator-selection.json'), 'operator selection');
  const sourceCommit = stringField(selection.sourceCommit, 'source commit', /^[a-f0-9]{40}$/);
  requireValue(cleanCommit() === sourceCommit, 'published source revision differs from prepared checkout');
  const store = s3Store(bucket, environment);
  const resolved = resolveOperator(
    store,
    parseRevisionRef(selection.accounts, environment, 'accounts').ref,
    parseRevisionRef(selection.nameCore, environment, 'nameCore').ref,
    parseRevisionRef(selection.forwardingTable, environment, 'forwardingTable').ref,
    parseRevisionRef(selection.channel, environment, 'channel').ref,
  );
  const current = readCurrent(store, operatorUnit, id);
  const expected = selection.previous === null ? null : parseRevisionRef(selection.previous, environment, 'operator').ref;
  requireValue(sameRef(current?.ref, expected), 'operator current receipt changed since preparation');
  // A runtime update keeps the entry and foundation plan its deployed revision recorded.
  const kept = selection.runtimeOnly === true ? current?.record : undefined;
  requireValue(selection.runtimeOnly !== true || kept, 'a runtime update needs a deployed operator');
  const foundation = terraformOutputs(path.join(directory, 'resolver-foundation.json'));
  const runtime = terraformOutputs(path.join(directory, 'resolver-runtime.json'));
  requireValue(
    foundation.environment === environment &&
      foundation.operator_id === id &&
      bootstrapRetired(foundation) &&
      runtime.operator_id === id,
    'resolver Terraform outputs disagree with the operator namespace',
  );
  const { ref: bootstrap, receipt: bootstrapReceipt } = bootstrapRecord(bucket, environment, id, foundation);
  const image = readJson(path.join(directory, 'resolver-image.json'), 'resolver image');
  const digest = stringField(image.digest, 'resolver image digest', imageDigestPattern);
  requireValue(image.sourceCommit === sourceCommit, 'resolver image source differs from checkout');
  const imageRef = parseCatalogRef(
    readJson(path.join(directory, 'image-ref.json'), 'resolver image reference'),
    environment,
    `${unitDirectory('operator', id)}/image/`,
  );
  const imageRecord = record(fetchCatalogJson(bucket, imageRef), 'resolver image record');
  requireValue(
    imageRecord.environment === environment &&
      imageRecord.operatorId === id &&
      record(imageRecord.image, 'recorded image').digest === digest &&
      record(imageRecord.image, 'recorded image').image === image.image &&
      JSON.stringify(imageRecord.resolverPin) === JSON.stringify(resolverPins()),
    'resolver image record differs from selected image or verifier pins',
  );
  const functionName = stringField(runtime.gateway_function_name, 'gateway function name');
  const lambda = record(
    parseJson(
      run('aws', ['lambda', 'get-function', '--function-name', functionName, '--output', 'json', '--no-cli-pager'])
        .stdout,
      'gateway Lambda',
    ),
    'gateway Lambda',
  );
  requireValue(
    String(record(lambda.Code, 'Lambda code').ImageUri).endsWith(`@${digest}`),
    'running gateway image differs from pinned digest',
  );
  const observed = await checkOperatorRuntime(runtime, 'live');
  const watcherAccount = readJson(path.join(directory, 'watcher-account.json'), 'funded watcher account');
  requireValue(BigInt(String(watcherAccount.feeJuiceBalance)) > 0n, 'watcher account funding observation is absent');
  requireValue(
    !kept || watcherAccount.account === record(kept.watcherAccount, 'current watcher account').account,
    'watcher account differs from the deployed revision',
  );
  const entry = kept ? { entry: kept.entry } : readJson(path.join(directory, 'operator-entry.json'), 'operator entry');
  const planRef = (stage: 'runtime'): CatalogRef => {
    const ref = parseCatalogRef(
      readJson(path.join(directory, 'plans', `${stage}-plan-ref.json`), `${stage} plan reference`),
      environment,
      `${unitDirectory('operator', id)}/plans/${stage}/`,
    );
    fetchCatalogBytes(bucket, ref);
    return ref;
  };
  // The foundation was planned and applied by the provisioning job; its bootstrap receipt names those plans. The
  // ensure plan created or updated the foundation; when the ensure step deferred to an active host, the bootstrap
  // plan is the one that applied it.
  const foundationPlans = record(bootstrapReceipt.plans ?? {}, 'bootstrap plans');
  const foundationPlan = foundationPlans.ensure ?? foundationPlans.bootstrap;
  requireValue(kept || foundationPlan, 'bootstrap receipt names no foundation plan');
  const plans = {
    ...(kept
      ? record(kept.plans, 'current plans')
      : {
          foundation: parseCatalogRef(foundationPlan, environment, `${unitDirectory('operator', id)}/plans/foundation-`),
          foundationBootstrap: parseCatalogRef(
            foundationPlans.bootstrap,
            environment,
            `${unitDirectory('operator', id)}/plans/foundation-bootstrap/`,
          ),
          foundationRetire: parseCatalogRef(
            foundationPlans.retire,
            environment,
            `${unitDirectory('operator', id)}/plans/foundation-retire/`,
          ),
        }),
    runtime: planRef('runtime'),
  };
  const receipt = {
    stage: 'deployed',
    requires: resolved.requires,
    sourceCommit,
    operator: stringField(selection.operator, 'operator', address),
    entry: parseEntry(entry.entry),
    entryTxHash: entry.txHash ?? null,
    image: imageRef,
    // The digest is the fact a revision turns on; the record reference above is stable for the same bytes.
    imageDigest: digest,
    foundation,
    runtime,
    runtimeConfig: readJson(path.join(directory, 'runtime.tfvars.json'), 'runtime inputs'),
    watcherAccount,
    secretVersions: secretEvidence(environment, record(foundation.secret_arns, 'resolver secret ARNs')),
    plans,
    bootstrap,
    state: { foundation: stateKey(environment, id, 'foundation'), runtime: stateKey(environment, id, 'runtime') },
    observed,
  };
  const { ref, record: published } = publishRevision(store, operatorUnit, id, receipt, { expected });
  writeJson(path.join(directory, 'operator-output.json'), published);
  console.log(JSON.stringify(ref, null, 2));
}
