import { type ContractArtifact, type NoirCompiledContract, loadContractArtifact } from '@aztec-labs/aztec.js/abi';
import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { BatchCall, Contract, type DeployMethod } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { TxStatus } from '@aztec-labs/aztec.js/tx';
import { ContractInitializationStatus } from '@aztec-labs/aztec.js/wallet';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import type { BlockTag } from '@aztec-labs/stdlib/block';
import {
  type ContractInstanceWithAddress,
  computeContractAddressFromInstance,
  getContractClassFromArtifact,
  getContractInstanceFromInstantiationParams,
} from '@aztec-labs/stdlib/contract';
import { deriveStorageSlotInMap } from '@aztec-labs/stdlib/hash';
import { PublicKeys } from '@aztec-labs/stdlib/keys';
import type { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import type { DeployerAccount } from '../bridge/deploy_l2_token.js';
import { instanceRecord } from '../bridge/token_immutables.js';
import type { deploymentAztecNode } from '../lib/aztec_node.js';
import { buildRun, bytes32, noArgs, record, requireValue, root, stringField } from '../lib/commands.js';
import { etherplanMixer } from '../lib/unit_id.js';
import {
  type VerificationPolicy,
  type VerificationSeed,
  type VerificationService,
  type VerificationTier,
  parseVerificationSeed,
} from './parse_bridge_factory_seed.js';

// The L2 contracts of a bridge factory: one ZkPassportCredentials contract for each provider of its seed, with the
// policies of the provider, and one DepositAuth contract with the tiers of the seed. The L2 deployer account owns all
// of them. The root of a bridge whose Portal names the DepositAuth sets the limit of each tier at the Portal that the
// bridge seed gives. Nothing changes or removes a policy, a tier or a limit, so the lists only grow, and a check after
// the deploy holds for the life of the bridge factory.

type Node = ReturnType<typeof deploymentAztecNode>;
type StorageNode = Pick<Node, 'getPublicStorageAt'>;

const contracts = {
  credentials: { project: 'zkpassport_credentials_contract', name: 'ZkPassportCredentials' },
  depositAuth: { project: 'deposit_auth_contract', name: 'DepositAuth' },
} as const;
type Name = keyof typeof contracts;

const output = () => path.join(root, 'dist/l2_verification');
const artifactFile = (name: Name) => path.join(output(), 'artifacts', `${contracts[name].name}.json`);

// build_l2_verification: compiles ZkPassportCredentials and DepositAuth, or takes them from a Noir build-cache hit.
export function buildL2Verification(args: string[]): void {
  noArgs(args, 'build_l2_verification');
  rmSync(output(), { recursive: true, force: true });
  mkdirSync(path.join(output(), 'artifacts'), { recursive: true });
  for (const { project, name } of Object.values(contracts)) {
    const directory = path.join(root, 'noir-projects', project);
    const compiled = path.join(directory, `target/${project}-${name}.json`);
    if (process.env.NOIR_BUILD_CACHE_HIT !== 'true' || !existsSync(compiled))
      buildRun('aztec', ['compile', '--inliner-aggressiveness', '0'], directory);
    copyFileSync(compiled, path.join(output(), 'artifacts', `${name}.json`));
  }
}

export type BuiltVerification = Record<Name, { artifact: ContractArtifact; classId: string }>;

export async function builtVerificationArtifacts(): Promise<BuiltVerification> {
  const built = {} as BuiltVerification;
  for (const name of Object.keys(contracts) as Name[]) {
    const file = artifactFile(name);
    let compiled: NoirCompiledContract;
    try {
      compiled = JSON.parse(readFileSync(file, 'utf8')) as NoirCompiledContract;
    } catch (error) {
      throw new Error(`Cannot read ${file}; run build_l2_verification first`, { cause: error });
    }
    const artifact = loadContractArtifact(compiled);
    requireValue(artifact.name === contracts[name].name, `Expected ${contracts[name].name}, found ${artifact.name}`);
    built[name] = { artifact, classId: (await getContractClassFromArtifact(artifact)).id.toString() };
  }
  return built;
}

// One L2 contract of a bridge factory: a universal deploy whose constructor takes the owner, and for
// ZkPassportCredentials its service.
export type VerificationContract = { address: string; classId: string; salt: string; initializationHash: string };

// One provider of a bridge factory: its ZkPassportCredentials contract, with the service of the contract and its
// policies.
export type ProviderDeployment = {
  credentials: VerificationContract;
  service: VerificationService;
  policies: VerificationPolicy[];
};

// What a bridge factory records about its L2 contracts: the owner, the DepositAuth, each provider, and the tiers of the
// DepositAuth. The owner and the DepositAuth are fixed for the bridge factory. The providers, their policies and the
// tiers only grow.
export type VerificationDeployment = {
  owner: string;
  depositAuth: VerificationContract;
  providers: ProviderDeployment[];
  tiers: VerificationTier[];
};

// The L2 deployer account that sends the transactions of a step, with the fee that it pays.
export type L2Sender = { wallet: EmbeddedWallet; from: AztecAddress; fee: DeployerAccount['fee'] };
// The L2 deployer account with the L2 contracts of the bridge factory, and the Aztec node that reads their state.
export type DepositAuthSender = L2Sender & {
  node: StorageNode;
  built: BuiltVerification;
  verification: VerificationDeployment;
};

// The salt of a contract derives from the Etherplan mixer of the bridge factory alone: `depositAuth`, or
// `credentials:<index>` for the provider at that index. Thus the DepositAuth address does not depend on the policies,
// the providers or the tiers, and each Portal of the factory keeps it when they grow.
function salt(environment: string, factoryId: string, label: string): Fr {
  return sha256ToField([Buffer.from(`${etherplanMixer(environment, 'bridgeFactory', factoryId)}:${label}`)]);
}

// The arguments of the constructor of each contract: the owner, and for ZkPassportCredentials the domain of the proofs
// that it accepts, hashed as the zkPassport library's `scope_hash`, the dev mode, and the zero address as the local
// registry. On the Aztec testnet and mainnet, ZkPassportCredentials uses zkPassport's registry and ignores the local
// registry.
function constructorArgs(name: Name, owner: string, service?: VerificationService) {
  const ownerAddress = AztecAddress.fromStringUnsafe(owner);
  if (name === 'depositAuth') return [ownerAddress];
  requireValue(service, 'ZkPassportCredentials needs a service');
  return [ownerAddress, sha256ToField([Buffer.from(service.domain)]), service.devMode, AztecAddress.ZERO];
}

async function predictContract(
  built: BuiltVerification,
  name: Name,
  owner: string,
  value: Fr,
  service?: VerificationService,
): Promise<VerificationContract> {
  const instance = await getContractInstanceFromInstantiationParams(built[name].artifact, {
    constructorArgs: constructorArgs(name, owner, service),
    salt: value,
    deployer: AztecAddress.ZERO,
  });
  return {
    address: instance.address.toString(),
    classId: instance.currentContractClassId.toString(),
    salt: instance.salt.toString(),
    initializationHash: instance.initializationHash.toString(),
  };
}

// The L2 contracts of bridge factory `factoryId` that `owner` owns, from the built artifacts and the verification seed.
export async function predictVerification(
  built: BuiltVerification,
  environment: string,
  factoryId: string,
  owner: string,
  seed: VerificationSeed,
): Promise<VerificationDeployment> {
  stringField(owner, 'L2 verification owner', bytes32);
  const providers: ProviderDeployment[] = [];
  for (const [index, { service, policies }] of seed.providers.entries()) {
    const credentials = await predictContract(
      built,
      'credentials',
      owner,
      salt(environment, factoryId, `credentials:${index}`),
      service,
    );
    providers.push({ credentials, service, policies });
  }
  return {
    owner,
    depositAuth: await predictContract(built, 'depositAuth', owner, salt(environment, factoryId, 'depositAuth')),
    providers,
    tiers: seed.tiers,
  };
}

function parseContract(value: unknown, name: string): VerificationContract {
  const c = record(value, name);
  requireValue(Object.keys(c).length === 4, `${name} has unknown fields`);
  return {
    address: stringField(c.address, `${name}.address`, bytes32),
    classId: stringField(c.classId, `${name}.classId`, bytes32),
    salt: stringField(c.salt, `${name}.salt`, bytes32),
    initializationHash: stringField(c.initializationHash, `${name}.initializationHash`, bytes32),
  };
}

export function parseVerificationDeployment(value: unknown, name = 'verification'): VerificationDeployment {
  const r = record(value, name);
  const fields = ['owner', 'depositAuth', 'providers', 'tiers'];
  requireValue(
    Object.keys(r).length === fields.length && fields.every(field => field in r),
    `${name} must contain ${fields.join(', ')}`,
  );
  requireValue(Array.isArray(r.providers), `${name}.providers must be a list`);
  const providers = r.providers.map((value, index) => {
    const provider = record(value, `${name}.providers[${index}]`);
    requireValue(
      Object.keys(provider).length === 3 && 'credentials' in provider,
      `${name}.providers[${index}] must contain credentials, service and policies`,
    );
    return provider;
  });
  // The service, the policies and the tiers have the rules of the seed.
  const seed = parseVerificationSeed(
    { providers: providers.map(({ service, policies }) => ({ service, policies })), tiers: r.tiers },
    name,
  );
  return {
    owner: stringField(r.owner, `${name}.owner`, bytes32),
    depositAuth: parseContract(r.depositAuth, `${name}.depositAuth`),
    providers: seed.providers.map((provider, index) => ({
      credentials: parseContract(providers[index]!.credentials, `${name}.providers[${index}].credentials`),
      ...provider,
    })),
    tiers: seed.tiers,
  };
}

// Whether `prefix` is the start of `list`.
function startsWith<T>(list: readonly T[], prefix: readonly T[]): boolean {
  return prefix.length <= list.length && prefix.every((item, index) => isDeepStrictEqual(item, list[index]));
}

// Fails unless `next` keeps everything that `recorded` has: the owner, the DepositAuth, each provider with its contract
// and its service, and the policies and the tiers, which can only get new entries at their ends.
export function requireVerificationGrowth(recorded: VerificationDeployment, next: VerificationDeployment): void {
  requireValue(
    recorded.owner.toLowerCase() === next.owner.toLowerCase() && isDeepStrictEqual(recorded.depositAuth, next.depositAuth),
    'the owner and the DepositAuth of the bridge factory differ from its record; they are fixed',
  );
  for (const [index, provider] of recorded.providers.entries()) {
    const nextProvider = next.providers[index];
    requireValue(
      nextProvider !== undefined &&
        isDeepStrictEqual(provider.credentials, nextProvider.credentials) &&
        isDeepStrictEqual(provider.service, nextProvider.service),
      `provider ${index} of the bridge factory differs from its record; a provider is fixed`,
    );
    requireValue(
      startsWith(nextProvider.policies, provider.policies),
      `the policies of provider ${index} do not start with the recorded policies; policies only grow`,
    );
  }
  requireValue(
    startsWith(next.tiers, recorded.tiers),
    'the tiers do not start with the recorded tiers; tiers only grow',
  );
}

// The L2 contracts of bridge factory `factoryId` that root bindings give, or undefined for a bridge factory whose seed
// has no `verification`. They must be the contracts that its seed gives.
export async function boundVerification(
  built: BuiltVerification | undefined,
  environment: string,
  factoryId: string,
  seed: VerificationSeed | undefined,
  value: unknown,
): Promise<VerificationDeployment | undefined> {
  if (!seed) {
    requireValue(value === undefined, `the bindings give L2 contracts to bridge factory ${factoryId}, which has none`);
    return undefined;
  }
  requireValue(built, 'the L2 contracts of a bridge factory need the built artifacts');
  const verification = parseVerificationDeployment(value, `${factoryId} verification`);
  const predicted = await predictVerification(built, environment, factoryId, verification.owner, seed);
  requireValue(
    isDeepStrictEqual(verification, predicted),
    `the L2 contracts of ${factoryId} differ from the ones its seed gives`,
  );
  return verification;
}

// The excluded countries as `create_policy` takes them: 24-bit codes, with zeros after the last one.
export function countryCodes(codes: string[]): number[] {
  const list = codes.map(code => (code.charCodeAt(0) << 16) | (code.charCodeAt(1) << 8) | code.charCodeAt(2));
  return [...list, ...Array<number>(16 - list.length).fill(0)];
}

// The function `name` of `contract`, or an error when its artifact has none.
function method(contract: Contract, name: string) {
  const fn = contract.methods[name];
  requireValue(fn, `${contract.artifact.name} artifact has no ${name} function`);
  return fn;
}

// The instance that a recorded contract names: a universal deploy of its class, with its salt and its initialization
// hash, and the default public keys.
async function recordedInstance(contract: VerificationContract): Promise<ContractInstanceWithAddress> {
  const classId = Fr.fromString(contract.classId);
  const preimage = {
    version: 2 as const,
    salt: Fr.fromString(contract.salt),
    deployer: AztecAddress.ZERO,
    originalContractClassId: classId,
    currentContractClassId: classId,
    initializationHash: Fr.fromString(contract.initializationHash),
    immutablesHash: Fr.ZERO,
    publicKeys: PublicKeys.default(),
  };
  const instance = { ...preimage, address: await computeContractAddressFromInstance(preimage) };
  requireValue(
    instance.address.toString().toLowerCase() === contract.address.toLowerCase(),
    `the recorded L2 contract ${contract.address} is not the instance its class, salt and initializer give`,
  );
  return instance;
}

// The contracts of a bridge factory record: the DepositAuth, then the ZkPassportCredentials contract of each provider.
function recordedContracts(expected: VerificationDeployment): { name: Name; contract: VerificationContract }[] {
  return [
    { name: 'depositAuth', contract: expected.depositAuth },
    ...expected.providers.map(provider => ({ name: 'credentials' as const, contract: provider.credentials })),
  ];
}

// Whether each contract is published at `tag`. It fails when a contract at the address differs from the instance the
// bridge factory recorded: the class, the salt and the arguments of the constructor. No contract can change its class.
export async function verifyPublishedVerification(
  node: Pick<Node, 'getContract'>,
  expected: VerificationDeployment,
  tag: 'latest' | 'checkpointed' = 'checkpointed',
): Promise<boolean> {
  for (const { name, contract } of recordedContracts(expected)) {
    const instance = await recordedInstance(contract);
    const live = await node.getContract(instance.address, tag);
    if (!live) return false;
    requireValue(
      isDeepStrictEqual(instanceRecord(live), instanceRecord(instance)),
      `${contracts[name].name} at ${instance.address} differs from the instance the bridge factory recorded`,
    );
  }
  return true;
}

// `count` fields of the storage variable `variable` of a contract at `tag`, at the slot of `keys` in its maps. A
// PublicImmutable keeps its packed value from its slot on, one field for each member of a struct in the order of the
// struct, and the hash of the value after it. A PublicMutable keeps its packed value from its slot on.
async function readStorage(
  node: StorageNode,
  tag: BlockTag,
  contract: { artifact: ContractArtifact; address: string },
  variable: string,
  keys: { toField: () => Fr }[],
  count: number,
): Promise<Fr[]> {
  const layout = contract.artifact.storageLayout[variable];
  requireValue(layout, `${contract.artifact.name} artifact has no ${variable} storage`);
  let slot = layout.slot;
  for (const key of keys) slot = await deriveStorageSlotInMap(slot, key);
  const address = AztecAddress.fromStringUnsafe(contract.address);
  const fields: Fr[] = [];
  for (let offset = 0; offset < count; offset++)
    fields.push(await node.getPublicStorageAt(tag, address, slot.add(new Fr(offset))));
  return fields;
}

const index = (value: number) => ({ toField: () => new Fr(value) });

// The fields that the L2 keeps for each entry of a list, as decimal strings: for a policy, its duration, its rule of one
// account per passport, its binding period, its namespace and its 16 excluded country codes; for a tier, its
// credentials contract and its policy. `create_policy` derives the nationality commitment of a policy from its excluded
// codes, so the codes stand for it.
type Entry = string[];

function policyEntry(policy: VerificationPolicy): Entry {
  return [
    policy.duration,
    policy.enforceUniqueness ? '1' : '0',
    policy.bindingPeriod,
    policy.identityNamespace,
    ...countryCodes(policy.excludedCountries).map(String),
  ];
}

function tierEntries(verification: VerificationDeployment): Entry[] {
  return verification.tiers.map(tier => {
    const provider = verification.providers[tier.provider];
    requireValue(provider, `tier names provider ${tier.provider}, which the bridge factory does not have`);
    return [Fr.fromString(provider.credentials.address).toBigInt().toString(), String(tier.policy)];
  });
}

const decimals = (fields: Fr[]) => fields.map(field => field.toBigInt().toString());

// The policies of the ZkPassportCredentials contract at `address` at `tag`. A contract whose constructor has not run
// has none.
async function heldPolicies(node: StorageNode, built: BuiltVerification, address: string, tag: BlockTag) {
  const contract = { artifact: built.credentials.artifact, address };
  const [count] = await readStorage(node, tag, contract, 'policy_count', [], 1);
  const policies: Entry[] = [];
  for (let id = 0; id < Number(count!.toBigInt()); id++) {
    const policy = await readStorage(node, tag, contract, 'policies', [index(id)], 4);
    const excluded = await readStorage(node, tag, contract, 'excluded_nationalities', [index(id)], 16);
    policies.push(decimals([...policy, ...excluded]));
  }
  return policies;
}

// The tiers of the DepositAuth at `address` at `tag`.
async function heldTiers(node: StorageNode, built: BuiltVerification, address: string, tag: BlockTag) {
  const contract = { artifact: built.depositAuth.artifact, address };
  const [count] = await readStorage(node, tag, contract, 'tier_count', [], 1);
  const tiers: Entry[] = [];
  for (let id = 0; id < Number(count!.toBigInt()); id++)
    tiers.push(decimals(await readStorage(node, tag, contract, 'tiers', [index(id)], 2)));
  return tiers;
}

// The number of entries of `expected` that the L2 holds (`held`). It fails when the L2 holds an entry that differs from
// the entry of `expected` with its ID, or, when `exact`, an entry that `expected` does not have.
function heldCount(held: Entry[], expected: Entry[], what: (id: number) => string, exact: boolean): number {
  for (const [id, entry] of held.entries()) {
    if (id >= expected.length) {
      requireValue(!exact, `${what(id)} is on the L2, and the seed does not have it; the lists only grow`);
      break;
    }
    requireValue(isDeepStrictEqual(entry, expected[id]), `${what(id)} on the L2 differs from the seed`);
  }
  return Math.min(held.length, expected.length);
}

// The entries of a list that the L2 holds (`read`). An entry that is only at the proposed tip can be pruned, and the
// next entry then takes its ID, so it fails unless the L2 has checkpointed each entry that it holds.
async function checkpointedEntries(read: (tag: BlockTag) => Promise<Entry[]>, what: string): Promise<Entry[]> {
  const proposed = await read('proposed');
  const checkpointed = await read('checkpointed');
  requireValue(isDeepStrictEqual(proposed, checkpointed), `${what} on the L2 are not checkpointed; run the root again`);
  return checkpointed;
}

// Whether the L2 at `tag` holds the contracts of `expected`, each published as the bridge factory recorded it, with
// each policy and each tier of `expected`. When `exact`, the L2 holds no other policy or tier. It fails when a contract,
// a policy or a tier differs from `expected`.
export async function verifyVerificationState(
  node: Pick<Node, 'getContract' | 'getPublicStorageAt'>,
  built: BuiltVerification,
  expected: VerificationDeployment,
  tag: 'latest' | 'checkpointed' = 'checkpointed',
  exact = true,
): Promise<boolean> {
  if (!(await verifyPublishedVerification(node, expected, tag))) return false;
  let complete = true;
  for (const [id, provider] of expected.providers.entries()) {
    const policies = provider.policies.map(policyEntry);
    const held = await heldPolicies(node, built, provider.credentials.address, tag);
    complete &&= heldCount(held, policies, policy => `policy ${policy} of provider ${id}`, exact) === policies.length;
  }
  const tiers = tierEntries(expected);
  const held = await heldTiers(node, built, expected.depositAuth.address, tag);
  return heldCount(held, tiers, tier => `DepositAuth tier ${tier}`, exact) === tiers.length && complete;
}

const timeoutSeconds = 1800;

// Sends `calls` in one transaction, and waits until it is checkpointed.
async function send(sender: L2Sender, calls: ConstructorParameters<typeof BatchCall>[1]): Promise<string> {
  const { receipt } = await new BatchCall(sender.wallet, calls).send({
    from: sender.from,
    fee: sender.fee,
    wait: { waitForStatus: TxStatus.CHECKPOINTED, timeout: timeoutSeconds },
  });
  return receipt.txHash.toString();
}

function requireOwner(sender: L2Sender, owner: string): void {
  requireValue(
    sender.from.toString().toLowerCase() === owner.toLowerCase(),
    `the L2 deployer account ${sender.from} is not the owner ${owner} of the bridge factory's L2 contracts`,
  );
}

// Sends the transactions that the L2 contracts of a bridge factory still need, and gives their record once every one
// is checkpointed. A rerun sends only what an earlier run left out. Before it sends anything, the step reads what the
// L2 holds, and fails when it holds a policy or a tier that the seed does not have, that differs from the seed, or that
// is not checkpointed. A bridge factory that has a revision (`recorded`) keeps the contracts, the policies and the
// tiers that it recorded: they must be on the L2 at the checkpointed tip, and the step deploys none of them again.
//
// Each transaction holds one new entry, so it stays within the calls of one account transaction and the public writes of
// one transaction. A contract whose constructor has not run is deployed in the transaction of its first new entry.
// Each ZkPassportCredentials contract with its new policies comes before the DepositAuth with its new tiers, because a
// tier names a policy.
export async function publishVerification(
  request: L2Sender & {
    node: Pick<Node, 'getContract' | 'getPublicStorageAt'>;
    built: BuiltVerification;
    expected: VerificationDeployment;
    recorded: VerificationDeployment | undefined;
  },
): Promise<VerificationDeployment & { txHashes: string[] }> {
  const { node, wallet, built, expected, recorded } = request;
  if (recorded)
    requireValue(
      await verifyVerificationState(node, built, recorded, 'checkpointed', false),
      'the recorded L2 contracts of the bridge factory are not on the L2 at the checkpointed tip; ' +
        'this run deploys no recorded L2 contract again',
    );

  // What each contract still needs: the calls of one entry each.
  type Pending = { name: Name; contract: VerificationContract; provider?: ProviderDeployment; entries: number[] };
  const pending: Pending[] = [];
  for (const [id, provider] of expected.providers.entries()) {
    const policies = provider.policies.map(policyEntry);
    const held = await checkpointedEntries(
      tag => heldPolicies(node, built, provider.credentials.address, tag),
      `the policies of provider ${id}`,
    );
    const from = heldCount(held, policies, policy => `policy ${policy} of provider ${id}`, true);
    pending.push({
      name: 'credentials',
      contract: provider.credentials,
      provider,
      entries: policies.map((_, policy) => policy).slice(from),
    });
  }
  const tiers = tierEntries(expected);
  const held = await checkpointedEntries(
    tag => heldTiers(node, built, expected.depositAuth.address, tag),
    'the tiers of the DepositAuth',
  );
  const from = heldCount(held, tiers, tier => `DepositAuth tier ${tier}`, true);
  pending.push({ name: 'depositAuth', contract: expected.depositAuth, entries: tiers.map((_, tier) => tier).slice(from) });

  const txHashes: string[] = [];
  for (const { name, contract, provider, entries } of pending) {
    const deployMethod = Contract.deploy(
      wallet,
      built[name].artifact,
      constructorArgs(name, expected.owner, provider?.service),
      undefined,
      { salt: Fr.fromString(contract.salt), universalDeploy: true },
    );
    const deploy = await deployCalls(wallet, contract, deployMethod);
    if (deploy.length === 0 && entries.length === 0) continue;
    requireOwner(request, expected.owner);
    const instance = await deployMethod.getInstance();
    requireValue(
      instance.address.toString().toLowerCase() === contract.address.toLowerCase(),
      `${contracts[name].name} would deploy at ${instance.address}, not at ${contract.address}`,
    );
    const deployed = await deployMethod.register();
    const calls = entries.map(entry => {
      if (!provider) {
        const tier = expected.tiers[entry]!;
        return method(deployed, 'add_tier')(entry, {
          credentials: AztecAddress.fromStringUnsafe(expected.providers[tier.provider]!.credentials.address),
          policy_id: tier.policy,
        });
      }
      const policy = provider.policies[entry]!;
      return method(deployed, 'create_policy')(
        entry,
        BigInt(policy.duration),
        policy.enforceUniqueness,
        BigInt(policy.bindingPeriod),
        new Fr(BigInt(policy.identityNamespace)),
        countryCodes(policy.excludedCountries),
      );
    });
    txHashes.push(await send(request, [...deploy, ...calls.slice(0, 1)]));
    for (const call of calls.slice(1)) txHashes.push(await send(request, [call]));
  }

  // The step gives the record when the node serves each entry at the checkpointed tip.
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (!(await verifyVerificationState(node, built, expected))) {
    requireValue(Date.now() < deadline, `the L2 contracts of the bridge factory are not checkpointed`);
    await sleep(12_000);
  }
  return { ...expected, txHashes };
}

// The deploy calls of a contract whose constructor has not run, or none. Anyone can publish the instance of a universal
// deploy without its constructor, so the deploy publishes the instance only when it is not published.
async function deployCalls(wallet: EmbeddedWallet, contract: VerificationContract, deployMethod: DeployMethod) {
  const metadata = await wallet.getContractMetadata(AztecAddress.fromStringUnsafe(contract.address));
  return metadata.initializationStatus === ContractInitializationStatus.INITIALIZED
    ? []
    : [await deployMethod.request({ skipInstancePublication: metadata.isContractPublished })];
}

// The limit of each tier of `verification` at `portal` at `tag`, as a decimal string, or 0 when it is not set.
// DepositAuth keeps each limit in a PublicImmutable in a map of maps.
export async function heldLimits(
  node: StorageNode,
  built: BuiltVerification,
  verification: VerificationDeployment,
  portal: string,
  tag: BlockTag,
): Promise<string[]> {
  const contract = { artifact: built.depositAuth.artifact, address: verification.depositAuth.address };
  const limits: string[] = [];
  for (const tier of verification.tiers.keys()) {
    const [limit] = await readStorage(node, tag, contract, 'limits', [index(tier), EthAddress.fromString(portal)], 1);
    limits.push(limit!.toBigInt().toString());
  }
  return limits;
}

// Whether the limits at `portal` at `tag` are `limits`, keyed by tier ID: a tier that `limits` does not name has no
// limit. It fails when `limits` names a tier that the bridge factory does not have.
export async function verifyDepositLimits(
  node: StorageNode,
  built: BuiltVerification,
  verification: VerificationDeployment,
  portal: string,
  limits: Record<string, string> | undefined,
  tag: BlockTag,
): Promise<boolean> {
  const expected = expectedLimits(verification, limits);
  return isDeepStrictEqual(await heldLimits(node, built, verification, portal, tag), expected);
}

// The limit of each tier of `verification` that `limits` gives, or 0.
function expectedLimits(verification: VerificationDeployment, limits: Record<string, string> | undefined): string[] {
  for (const tier of Object.keys(limits ?? {}))
    requireValue(
      Number(tier) < verification.tiers.length,
      `a limit names tier ${tier}, and the bridge factory has ${verification.tiers.length} tiers`,
    );
  return verification.tiers.map((_, tier) => limits?.[tier] ?? '0');
}

// Sets the limit of each tier at the Portal of bridge `bridgeId` that the bridge seed gives (`limits`, keyed by tier
// ID), and gives the limits that DepositAuth then holds, or undefined for none. A limit is set once, so the step sets
// only a limit that DepositAuth does not have, and it refuses any other limit, also a limit that the seed does not
// have. It reads every tier before it sends anything, and sends one limit in each transaction. It does this for a
// bridge that has a revision as for a new one: the Portal address is fixed before the Portal exists. A Portal that
// names no DepositAuth (`depositAuth` undefined) has no limit: the step reads and sends nothing, and refuses a limit.
export async function publishDepositLimits(request: {
  bridgeId: string;
  portal: string;
  limits: Record<string, string> | undefined;
  depositAuth?: DepositAuthSender;
}): Promise<Record<string, string> | undefined> {
  const { bridgeId, portal, limits, depositAuth } = request;
  if (!depositAuth) {
    requireValue(limits === undefined, `bridge ${bridgeId} has a deposit limit, and its Portal names no DepositAuth`);
    return undefined;
  }
  const { wallet, node, built, verification } = depositAuth;
  const expected = expectedLimits(verification, limits);
  const current = await heldLimits(node, built, verification, portal, 'proposed');
  const missing: number[] = [];
  for (const [tier, limit] of current.entries()) {
    if (limit === '0' && expected[tier] !== '0') missing.push(tier);
    else
      requireValue(
        limit === expected[tier],
        `DepositAuth tier ${tier} has the limit ${limit} at the Portal of bridge ${bridgeId}, and its seed has ` +
          `${expected[tier] === '0' ? 'none' : expected[tier]}; a limit is set once`,
      );
  }
  if (missing.length > 0) {
    requireOwner(depositAuth, verification.owner);
    const artifact = built.depositAuth.artifact;
    await wallet.registerContract(await recordedInstance(verification.depositAuth), artifact);
    const contract = Contract.at(AztecAddress.fromStringUnsafe(verification.depositAuth.address), artifact, wallet);
    for (const tier of missing)
      await send(depositAuth, [
        method(contract, 'set_limit')(tier, EthAddress.fromString(portal), BigInt(expected[tier]!)),
      ]);
  }
  // A run after an earlier one sent a limit can see it before it is checkpointed. The step gives the limits only when
  // they are checkpointed: a limit that the L2 drops before its checkpoint is not in the record.
  requireValue(
    await verifyDepositLimits(node, built, verification, portal, limits, 'checkpointed'),
    `the limits of DepositAuth at the Portal of bridge ${bridgeId} are not checkpointed; run the root again`,
  );
  return limits;
}
