import { getContractAddress } from 'viem';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { bridgeUnit } from '../bridge/bridge_receipt.js';
import { bridgeFactoryUnit } from '../bridge_factory/bridge_factory_receipt.js';
import { channelUnit } from '../channel/channel_record.js';
import { featureUnit } from '../feature/feature_record.js';
import { root } from '../lib/commands.js';
import type { CatalogRef } from '../lib/s3_catalog_store.js';
import type { TableRow } from '../names/table_rows.js';
import {
  type Candidate,
  type Requires,
  type Store,
  type UnitIdentity,
  type UnitSpec,
  buildRecord,
  dependency,
  unitDirectory,
} from '../lib/unit_record.js';

// Shared test fixtures: a catalog in memory or behind a fake `aws`, and unit records to fill it with.

type Json = Record<string, unknown>;
// A candidate as tests build it: any body, with a stage and dependencies.
export type TestCandidate = Json & { stage: string; requires: Requires };

export const dev = JSON.parse(readFileSync(path.join(root, 'environments/profiles/dev.json'), 'utf8'));
export const chain = dev.chain;
// The L2 test bridges and channels serve: a rollup version the dev Registry knows.
export const l2 = { rollupVersion: '1821665230', rollup: '0xD73A91bdcF6891C7642F3e460036e1ef2CC23178' };
export const onChain = {
  l1ChainId: chain.chainId,
  l1GenesisHash: chain.genesisHash,
  ...l2,
};
export const hex = (digit: string, length: number) => `0x${digit.repeat(length)}`;

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const etag = (bytes: Buffer) => `"${sha256(bytes).slice(0, 12)}"`;
const json = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);

export type TestCatalog = Store & {
  // Stores a JSON object under `directory`, named by its SHA-256, without checking it.
  add(directory: string, value: unknown): CatalogRef;
  // Stores bytes as `directory/<sha256>.json`, or as `directory/<sha256>/<file>` as artifacts are named.
  addBytes(directory: string, bytes: Buffer, file?: string): CatalogRef;
  // Replaces the bytes at `key`, as a tampered object would.
  overwrite(key: string, bytes: Buffer): void;
  // Points `directory/current.json` at `ref`.
  setCurrent(directory: string, ref: CatalogRef): void;
  // Stores the record a candidate becomes, as the unit's current revision unless `current` is false.
  addRecord<B>(
    spec: UnitSpec<B>,
    id: string,
    candidate: TestCandidate,
    options?: { previous?: CatalogRef | null; current?: boolean },
  ): CatalogRef;
  read(key: string): Json;
  keys(): string[];
};

function testCatalog(
  environment: string,
  load: () => Map<string, Buffer>,
  save: (objects: Map<string, Buffer>) => void,
): TestCatalog {
  const key = (suffix: string) => `oxide-poc/${environment}/${suffix}`;
  const put = (name: string, bytes: Buffer) => {
    const objects = load();
    objects.set(name, bytes);
    save(objects);
  };
  const add = (directory: string, value: unknown) => {
    const bytes = json(value);
    const ref = { path: key(`${directory}/${sha256(bytes)}.json`), sha256: sha256(bytes) };
    put(ref.path, bytes);
    return ref;
  };
  const setCurrent = (directory: string, ref: CatalogRef) => put(key(`${directory}/current.json`), json(ref));
  return {
    environment,
    fetch: ref => {
      const bytes = load().get(ref.path);
      if (!bytes) throw new Error(`missing ${ref.path}`);
      if (sha256(bytes) !== ref.sha256) throw new Error(`catalog SHA256 mismatch: ${ref.path}`);
      return JSON.parse(bytes.toString('utf8'));
    },
    list: prefix => [...load().keys()].filter(name => name.startsWith(key(prefix))).map(name => name.slice(key('').length)).sort(),
    publish: add,
    pointer: directory => {
      const bytes = load().get(key(`${directory}/current.json`));
      return bytes ? { ref: JSON.parse(bytes.toString('utf8')), etag: etag(bytes) } : undefined;
    },
    movePointer: (directory, ref, from) => {
      const bytes = load().get(key(`${directory}/current.json`));
      if (from ? !bytes || etag(bytes) !== from.etag : bytes) throw new Error('PreconditionFailed');
      setCurrent(directory, ref);
    },
    add,
    addBytes: (directory, bytes, file) => {
      const name = file ? `${sha256(bytes)}/${file}` : `${sha256(bytes)}.json`;
      const ref = { path: key(`${directory}/${name}`), sha256: sha256(bytes) };
      put(ref.path, bytes);
      return ref;
    },
    overwrite: put,
    setCurrent,
    addRecord: (spec, id, candidate, { previous = null, current = true } = {}) => {
      const directory = unitDirectory(spec.kind, id);
      const ref = add(directory, buildRecord(spec, environment, id, candidate as Candidate<never>, previous));
      if (current) setCurrent(directory, ref);
      return ref;
    },
    read: name => JSON.parse(load().get(name)!.toString('utf8')),
    keys: () => [...load().keys()],
  };
}

export function memoryStore(environment = 'dev'): TestCatalog {
  let objects = new Map<string, Buffer>();
  return testCatalog(
    environment,
    () => new Map(objects),
    next => {
      objects = next;
    },
  );
}

// An S3 bucket held in one JSON file of base64 objects, with the ETag preconditions that pointer writes use.
const fakeAwsScript = `#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const valued = new Set(['--bucket', '--key', '--region', '--output', '--body', '--content-type', '--checksum-sha256',
  '--if-match', '--if-none-match', '--checksum-mode', '--prefix', '--query', '--continuation-token']);
const flags = {};
const positional = [];
for (let i = 2; i < args.length; i++) {
  if (valued.has(args[i])) flags[args[i]] = args[++i];
  else if (!args[i].startsWith('--')) positional.push(args[i]);
}
const file = process.env.FAKE_S3_MAP;
const objects = JSON.parse(readFileSync(file, 'utf8'));
const key = flags['--key'];
const bytes = objects[key] === undefined ? undefined : Buffer.from(objects[key], 'base64');
const etag = value => '"' + createHash('sha256').update(value).digest('hex').slice(0, 12) + '"';
if (args[0] === 'ssm' && args[1] === 'get-parameter') {
  console.error('An error occurred (ParameterNotFound)');
  process.exit(254);
}
if (args[0] !== 's3api') process.exit(2);
if (args[1] === 'list-objects-v2') {
  const keys = Object.keys(objects).filter(name => name.startsWith(flags['--prefix'])).sort();
  console.log(JSON.stringify({ Contents: keys.map(Key => ({ Key })), IsTruncated: false }));
} else if (args[1] === 'get-object') {
  if (!bytes) { console.error('An error occurred (NoSuchKey)'); process.exit(1); }
  writeFileSync(positional[0], bytes);
  console.log(JSON.stringify({ ETag: etag(bytes) }));
} else if (args[1] === 'head-object') {
  if (!bytes) { console.error('Not Found'); process.exit(1); }
  console.log(JSON.stringify({ ChecksumSHA256: createHash('sha256').update(bytes).digest('base64') }));
} else if (args[1] === 'put-object') {
  if (flags['--if-none-match'] && bytes) { console.error('PreconditionFailed'); process.exit(1); }
  if (flags['--if-match'] && (!bytes || flags['--if-match'] !== etag(bytes))) {
    console.error('PreconditionFailed'); process.exit(1);
  }
  objects[key] = readFileSync(flags['--body']).toString('base64');
  writeFileSync(file, JSON.stringify(objects));
  console.log('{}');
} else process.exit(2);
`;

// A catalog that CLI commands reach through a fake `aws` on PATH. `env` puts it there.
export function fakeAws(directory: string, environment = 'dev'): TestCatalog & { env: Record<string, string> } {
  const bin = path.join(directory, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, 'aws'), fakeAwsScript, { mode: 0o755 });
  const mapFile = path.join(directory, 's3-objects.json');
  writeFileSync(mapFile, '{}');
  const load = () =>
    new Map(
      Object.entries(JSON.parse(readFileSync(mapFile, 'utf8')) as Record<string, string>).map(([name, value]) => [
        name,
        Buffer.from(value, 'base64'),
      ]),
    );
  const save = (objects: Map<string, Buffer>) =>
    writeFileSync(
      mapFile,
      JSON.stringify(Object.fromEntries([...objects].map(([name, value]) => [name, value.toString('base64')]))),
    );
  return {
    ...testCatalog(environment, load, save),
    env: { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`, FAKE_S3_MAP: mapFile },
  };
}

export const seed = {
  underlyingAddress: hex('5', 40),
  underlyingCodeHash: hex('6', 64),
  bridgeFactory: 'bfc-v1',
  rollupVersion: l2.rollupVersion,
  txAmountCap: '100',
  rate: '1',
  globalLimit: '1000',
  withdrawalSubsidyEnabled: false,
  withdrawalPriceFeedAddress: hex('c', 40),
  withdrawalPriceFeedCodeHash: hex('c', 64),
  withdrawalFee: '10',
};

export const proof = (digit: string) => ({
  blockNumber: '1',
  transactionHash: hex(digit, 64),
  blockHash: hex('9', 64),
  codeHash: hex(digit, 64),
});

export const portal = hex('1', 40);
export const token = hex('2', 64);

// The L2 token immutables of `bridgeCandidate`: its Portal, its bridge factory's TeeRegistry and its seed's cap.
export const tokenImmutables = {
  portal,
  teeRegistry: hex('7', 40),
  name: 'Oxide Dev',
  symbol: 'OXIDE',
  decimals: 18,
  maxNoteAmount: '100',
};

// A bridge's bridge run, on a seed already in the catalog. `requires` must name its bridge factory.
export function bridgeCandidate(id: string, seedRef: CatalogRef, overrides: Json = {}): TestCandidate {
  const value = {
    stage: 'verified',
    requires: {},
    retiredExecutors: [],
    workspace: `dev__${id}`,
    sourceCommit: 'a'.repeat(40),
    seed: seedRef,
    ...onChain,
    portal,
    token,
    txAmountCap: '100',
    teeRegistry: hex('7', 40),
    portalFactory: hex('6', 40),
    proverSubsidy: hex('9', 40),
    withdrawalSubsidy: createdWithdrawalSubsidy(hex('a', 40)),
    withdrawalPriceFeed: hex('c', 40),
    plainWithdrawalExecutor: hex('a', 40),
    firstProverProofSubmitter: hex('8', 40),
    fpcFunder: hex('b', 40),
    frozenNotesRefundVerifier: hex('e', 40),
    frozenDepositsRefundVerifier: hex('f', 40),
    unprocessedDepositRefundVerifier: hex('A', 40),
    frozenNotesRefundVkSha256: '1'.repeat(64),
    frozenDepositsRefundVkSha256: '2'.repeat(64),
    unprocessedDepositRefundVkSha256: '3'.repeat(64),
    claimFpc: { beneficiary: hex('4', 64), classId: hex('5', 64), salt: hex('6', 64) },
    l2Deployment: {
      address: token,
      classId: hex('7', 64),
      immutables: tokenImmutables,
      immutablesHash: hex('5', 64),
      locked: true,
      verifiedAt: 'checkpointed',
    },
    portalDeployment: proof('a'),
    peripheryDeployment: {
      plainWithdrawalExecutor: proof('b'),
      firstProverProofSubmitter: proof('8'),
      proverSubsidy: proof('c'),
      withdrawalSubsidy: { ...proof('b'), codeHash: hex('3', 64) },
      fpcFunder: proof('d'),
    },
    l2Artifact: {
      path: `oxide-poc/dev/artifacts/contracts/l2-token/${'e'.repeat(64)}/OxideToken.json`,
      sha256: 'e'.repeat(64),
      classId: hex('7', 64),
    },
    ...overrides,
  };
  return value;
}

// The bridge factory `bfc-v1` that `seed` names, published with its host release on first use.
export function testBridgeFactory(catalog: TestCatalog): CatalogRef {
  const current = catalog.pointer(unitDirectory('bridgeFactory', 'bfc-v1'));
  if (current) return current.ref;
  const hostRef = catalog.add('deployments/host/enc-test', hostRelease('enc-test'));
  return addBridgeFactory(catalog, 'bfc-v1', hostRef).ref;
}

// Publishes a seed and a first bridge revision of `id`, current unless told otherwise. The bridge requires the bridge
// factory `bfc-v1` unless `overrides` names other dependencies.
export function addBridge(catalog: TestCatalog, id: string, overrides: Json = {}, current = true, seedValue: Json = seed) {
  const seedRef = catalog.add(`deployments/seeds/bridges/${id}`, seedValue);
  const requires = { bridgeFactory: dependsOn(catalog, 'identity', testBridgeFactory(catalog)) };
  const candidate = bridgeCandidate(id, seedRef, { requires, ...overrides });
  return { seedRef, candidate, ref: catalog.addRecord(bridgeUnit, id, candidate, { current }) };
}

export function channelCandidate(overrides: Json = {}): TestCandidate {
  return {
    stage: 'verified',
    requires: {},
    ...onChain,
    sourceCommit: 'a'.repeat(40),
    executor: { address: hex('B', 40), codeHash: hex('b', 64) },
    broadcaster: {
      address: hex('c', 64),
      classId: hex('d', 64),
      verifiedAt: 'checkpointed',
      artifact: {
        path: `oxide-poc/dev/artifacts/contracts/l2-broadcaster/${'f'.repeat(64)}/Broadcaster.json`,
        sha256: 'f'.repeat(64),
      },
    },
    ...overrides,
  };
}

export function addChannel(catalog: TestCatalog, id: string, overrides: Json = {}) {
  return catalog.addRecord(channelUnit, id, channelCandidate(overrides));
}

// The PCR0 of the enclave in `hostRelease`, which `bridgeFactoryCandidate`'s TeeRegistry accepts.
export const hostPcr0 = 'AB'.repeat(48);

// A host release built here. It depends on no bridge; `pcr0` selects its enclave.
export function hostRelease(id: string, values: { pcr0?: string } = {}) {
  const artifact = (kind: string, file: string) => ({
    path: `oxide-poc/dev/artifacts/host/${kind}/${'f'.repeat(64)}/${file}`,
    sha256: 'f'.repeat(64),
  });
  return {
    environment: 'dev',
    hostReleaseId: id,
    sourceCommit: 'a'.repeat(40),
    builder: {},
    dockerImageId: `sha256:${'f'.repeat(64)}`,
    eif: artifact('eif', 'oxide.eif'),
    hostRuntimeBundle: artifact('runtime', 'host-runtime.tar.gz'),
    proxyBundle: artifact('proxy', 'proxy.bundle'),
    measurements: { PCR0: values.pcr0 ?? hostPcr0, PCR1: 'B'.repeat(96), PCR2: 'C'.repeat(96) },
  };
}

// A bridge factory run on a seed already in the catalog, whose TeeRegistry accepts `hostPcr0`.
export function bridgeFactoryCandidate(
  id: string,
  seedRef: CatalogRef,
  hostRef: CatalogRef,
  overrides: Json = {},
): TestCandidate {
  return {
    stage: 'verified',
    requires: {},
    workspace: `dev__${id}`,
    sourceCommit: 'a'.repeat(40),
    seed: seedRef,
    ...onChain,
    hostRelease: hostRef,
    pcr0: hostPcr0,
    pcr0Hash: hex('3', 64),
    owner: hex('4', 40),
    teeRegistry: hex('7', 40),
    portalFactory: hex('6', 40),
    certManager: hex('c', 40),
    nitroValidator: hex('d', 40),
    frozenNotesRefundVerifier: hex('e', 40),
    frozenDepositsRefundVerifier: hex('f', 40),
    unprocessedDepositRefundVerifier: hex('A', 40),
    frozenNotesRefundVkSha256: '1'.repeat(64),
    frozenDepositsRefundVkSha256: '2'.repeat(64),
    unprocessedDepositRefundVkSha256: '3'.repeat(64),
    teeRegistryDeployment: { ...proof('7'), blockNumber: '17' },
    portalFactoryDeployment: proof('6'),
    ...overrides,
  };
}

// Publishes a seed and a first bridge factory revision of `id` for the host release at `hostRef`.
export function addBridgeFactory(catalog: TestCatalog, id: string, hostRef: CatalogRef, overrides: Json = {}) {
  const seedRef = catalog.add(`deployments/seeds/bridge-factories/${id}`, {
    deployment: { rollupVersion: l2.rollupVersion, hostRelease: hostRef.path.split('/').at(-2) },
  });
  const candidate = bridgeFactoryCandidate(id, seedRef, hostRef, overrides);
  return { seedRef, candidate, ref: catalog.addRecord(bridgeFactoryUnit, id, candidate) };
}

// A dependency on the record at `ref` in `catalog`.
export function dependsOn(catalog: TestCatalog, pin: 'exact' | 'identity', ref: CatalogRef) {
  return dependency(pin, ref, catalog.read(ref.path) as unknown as UnitIdentity);
}

// The address at which a withdrawal executor's constructor creates its subsidy: its first CREATE.
export function createdWithdrawalSubsidy(executor: string): string {
  return getContractAddress({ opcode: 'CREATE', from: executor as `0x${string}`, nonce: 1n });
}

// The SIPA factories of a name-core revision in the fixtures, by SIPA type.
export const sipaFactories = {
  deposit: hex('0', 38) + 'f1',
  registration: hex('0', 38) + 'f2',
  add_passkey: hex('0', 38) + 'f3',
};

// The SIPA factories and implementations of a name-core revision in the fixtures.
export const sipaContracts = {
  depositSIPAFactory: sipaFactories.deposit,
  registrationSIPAFactory: sipaFactories.registration,
  addPasskeySIPAFactory: sipaFactories.add_passkey,
  depositSIPA: hex('0', 39) + '3',
  registrationSIPA: hex('0', 39) + '4',
  addPasskeySIPA: hex('0', 38) + '1e',
};

// A forwarding-table revision whose beneficiary row is `key`, with the bridge `ref` of that row.
export function forwardingTableCandidate(
  catalog: TestCatalog,
  beneficiary: { key: string; ref: CatalogRef },
  overrides: Json = {},
): TestCandidate {
  return {
    stage: 'deployed',
    requires: { [`bridge:${beneficiary.key}`]: dependsOn(catalog, 'identity', beneficiary.ref) },
    owner: hex('0', 39) + 'b',
    rollupVersion: l2.rollupVersion,
    table: hex('7', 39) + 'a',
    initialBeneficiary: hex('b', 40),
    beneficiary: hex('b', 40),
    beneficiaryRow: beneficiary.key,
    calls: {},
    ...overrides,
  };
}

// The rows that a name-core revision of the fixtures wrote on its table, one for each of `bridges`, keyed by row. Each
// lists the deposit and registration factories of the fixtures.
export function tableRowsOf(
  bridges: Record<string, { id: string; portal?: string; token?: string }>,
): Record<string, TableRow> {
  const factories = {
    [sipaFactories.deposit]: { sipaType: 'deposit' as const, sweepTip: '1', beneficiaryFee: '0' },
    [sipaFactories.registration]: { sipaType: 'registration' as const, sweepTip: '2', beneficiaryFee: '0' },
  };
  return Object.fromEntries(
    Object.entries(bridges).map(([key, item]) => [
      key,
      { bridge: item.id, token: item.token ?? seed.underlyingAddress, portal: item.portal ?? portal, factories },
    ]),
  );
}

// The seed of a Sky feature that binds the bridges of `bridges` by role.
export function featureSeed(bridges: Record<string, string>, variables: Json = {}): Json {
  return {
    project: 'sky',
    rollupVersion: l2.rollupVersion,
    bridges,
    variables: {
      skyDaiAddress: hex('d', 40),
      skyDaiCodeHash: hex('d', 64),
      ...variables,
    },
  };
}

// A first revision of a feature that binds the bridges of `bridges` by role, and deployed one contract.
export function featureCandidate(
  catalog: TestCatalog,
  id: string,
  bridges: Record<string, { id: string; ref: CatalogRef }>,
  overrides: Json = {},
): TestCandidate {
  return {
    stage: 'verified',
    requires: Object.fromEntries(
      Object.entries(bridges).map(([role, item]) => [`bridge:${role}`, dependsOn(catalog, 'identity', item.ref)]),
    ),
    workspace: `dev__${id}`,
    sourceCommit: 'a'.repeat(40),
    project: 'sky',
    ...onChain,
    seed: featureSeed(Object.fromEntries(Object.entries(bridges).map(([role, item]) => [role, item.id]))),
    contracts: {
      skyWithdrawalExecutor: {
        address: hex('5', 40),
        codeHash: hex('5', 64),
        deployment: { ...proof('5'), codeHash: hex('5', 64) },
        created: [{ getter: 'SUBSIDY', address: createdWithdrawalSubsidy(hex('5', 40)), codeHash: hex('6', 64) }],
      },
    },
    ...overrides,
  };
}

export function addFeature(
  catalog: TestCatalog,
  id: string,
  bridges: Record<string, { id: string; ref: CatalogRef }>,
  overrides: Json = {},
) {
  return catalog.addRecord(featureUnit, id, featureCandidate(catalog, id, bridges, overrides));
}
