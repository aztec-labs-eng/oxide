import { type ContractArtifact, type NoirCompiledContract, loadContractArtifact } from '@aztec-labs/aztec.js/abi';
import { NO_FROM } from '@aztec-labs/aztec.js/account';
import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { BatchCall, Contract } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { TxStatus } from '@aztec-labs/aztec.js/tx';
import { ContractInitializationStatus } from '@aztec-labs/aztec.js/wallet';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import {
  type ContractInstanceWithAddress,
  computeContractAddressFromInstance,
  getContractClassFromArtifact,
  getContractInstanceFromInstantiationParams,
} from '@aztec-labs/stdlib/contract';
import { PublicKeys } from '@aztec-labs/stdlib/keys';
import type { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import type { deploymentAztecNode } from '../lib/aztec_node.js';
import { buildRun, bytes32, noArgs, record, requireValue, root, stringField } from '../lib/commands.js';
import { etherplanMixer } from '../lib/unit_id.js';
import type { DeployerAccount } from './deploy_l2_token.js';
import {
  type BridgeSeedDocument,
  type VerificationSeed,
  deploymentSeedSha256,
  isVerifiedSeed,
} from './parse_bridge_seed.js';
import { instanceRecord } from './token_immutables.js';

// The L2 contracts of a verified bridge: a ZkPassportCredentials contract with one policy, and a DepositAuth contract
// with one tier, a credential of that policy, and the limit of that tier at the Portal. The L2 deployer account owns
// both. Nothing changes or removes a policy, a tier or a limit, so a check after the deploy holds for the life of the
// bridge.

type Node = ReturnType<typeof deploymentAztecNode>;

export const verificationPolicyId = 0;
export const verificationTier = 0;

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

// One L2 contract of a verified bridge: a universal deploy whose constructor takes the owner, and for
// ZkPassportCredentials its service.
export type VerificationContract = { address: string; classId: string; salt: string; initializationHash: string };

// What a verified bridge records about its L2 contracts.
export type VerificationDeployment = {
  owner: string;
  credentials: VerificationContract;
  depositAuth: VerificationContract;
  policyId: number;
  tier: number;
  depositLimit: string;
};

// The salt of each contract derives from the bridge's Etherplan mixer and its deployment seed. Each verified bridge has
// its own contracts, and a seed change before the first record gives new contracts, not the policy of the earlier
// seed.
function salt(environment: string, bridgeId: string, seedSha256: string, name: Name): Fr {
  return sha256ToField([Buffer.from(`${etherplanMixer(environment, 'bridge', bridgeId)}:${seedSha256}:${name}`)]);
}

// The arguments of the constructor of each contract: the owner, and for ZkPassportCredentials the domain of the proofs
// that it accepts, hashed as the zkPassport library's `scope_hash`, the dev mode, and the zero address as the local
// registry. On the Aztec testnet and mainnet, ZkPassportCredentials uses zkPassport's registry and ignores the local
// registry.
function constructorArgs(name: Name, owner: string, seed: VerificationSeed) {
  const ownerAddress = AztecAddress.fromStringUnsafe(owner);
  return name === 'credentials'
    ? [ownerAddress, sha256ToField([Buffer.from(seed.service.domain)]), seed.service.devMode, AztecAddress.ZERO]
    : [ownerAddress];
}

async function predictInstance(
  built: BuiltVerification,
  name: Name,
  owner: string,
  seed: VerificationSeed,
  value: Fr,
) {
  return await getContractInstanceFromInstantiationParams(built[name].artifact, {
    constructorArgs: constructorArgs(name, owner, seed),
    salt: value,
    deployer: AztecAddress.ZERO,
  });
}

function contractRecord(instance: ContractInstanceWithAddress): VerificationContract {
  return {
    address: instance.address.toString(),
    classId: instance.currentContractClassId.toString(),
    salt: instance.salt.toString(),
    initializationHash: instance.initializationHash.toString(),
  };
}

// The L2 contracts of bridge `bridgeId` that `owner` owns, from the built artifacts.
export async function predictVerification(
  built: BuiltVerification,
  environment: string,
  bridgeId: string,
  seedSha256: string,
  owner: string,
  seed: VerificationSeed,
): Promise<VerificationDeployment> {
  stringField(owner, 'L2 verification owner', bytes32);
  const instance = (name: Name) =>
    predictInstance(built, name, owner, seed, salt(environment, bridgeId, seedSha256, name));
  return {
    owner,
    credentials: contractRecord(await instance('credentials')),
    depositAuth: contractRecord(await instance('depositAuth')),
    policyId: verificationPolicyId,
    tier: verificationTier,
    depositLimit: seed.depositLimit,
  };
}

export function parseVerificationDeployment(value: unknown, name = 'verification'): VerificationDeployment {
  const r = record(value, name);
  const contract = (field: Name): VerificationContract => {
    const c = record(r[field], `${name}.${field}`);
    requireValue(Object.keys(c).length === 4, `${name}.${field} has unknown fields`);
    return {
      address: stringField(c.address, `${name}.${field}.address`, bytes32),
      classId: stringField(c.classId, `${name}.${field}.classId`, bytes32),
      salt: stringField(c.salt, `${name}.${field}.salt`, bytes32),
      initializationHash: stringField(c.initializationHash, `${name}.${field}.initializationHash`, bytes32),
    };
  };
  const fields = ['owner', 'credentials', 'depositAuth', 'policyId', 'tier', 'depositLimit'];
  requireValue(
    Object.keys(r).length === fields.length && fields.every(field => field in r),
    `${name} must contain ${fields.join(', ')}`,
  );
  requireValue(
    r.policyId === verificationPolicyId && r.tier === verificationTier,
    `${name} names another policy or tier than the bridge run deploys`,
  );
  return {
    owner: stringField(r.owner, `${name}.owner`, bytes32),
    credentials: contract('credentials'),
    depositAuth: contract('depositAuth'),
    policyId: verificationPolicyId,
    tier: verificationTier,
    depositLimit: stringField(r.depositLimit, `${name}.depositLimit`, /^[1-9][0-9]*$/),
  };
}

// The L2 contracts of verified bridge `bridgeId` that root bindings give, or undefined for a plain bridge. They must be
// the contracts that its current deployment seed gives.
export async function boundVerification(
  environment: string,
  bridgeId: string,
  document: BridgeSeedDocument,
  value: unknown,
): Promise<VerificationDeployment | undefined> {
  const seed = document.deployment;
  if (!isVerifiedSeed(seed)) {
    requireValue(value === undefined, `the bindings give L2 contracts to plain bridge ${bridgeId}`);
    return undefined;
  }
  const { portalFactory: _factory, ...bound } = record(value, `${bridgeId} verification`);
  const verification = parseVerificationDeployment(bound, `${bridgeId} verification`);
  const predicted = await predictVerification(
    await builtVerificationArtifacts(),
    environment,
    bridgeId,
    deploymentSeedSha256(document),
    verification.owner,
    seed.verification,
  );
  requireValue(
    isDeepStrictEqual(verification, predicted),
    `the L2 contracts of ${bridgeId} differ from the ones its seed gives`,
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

// Whether each contract is published at `tag`. It fails when a contract at the address differs from the instance the
// bridge recorded: the class, the bridge's salt and the arguments of the constructor. Neither contract can change its
// class.
export async function verifyPublishedVerification(
  node: Pick<Node, 'getContract'>,
  expected: VerificationDeployment,
  tag: 'latest' | 'checkpointed' = 'checkpointed',
): Promise<boolean> {
  for (const name of Object.keys(contracts) as Name[]) {
    const instance = await recordedInstance(expected[name]);
    const live = await node.getContract(instance.address, tag);
    if (!live) return false;
    requireValue(
      isDeepStrictEqual(instanceRecord(live), instanceRecord(instance)),
      `${contracts[name].name} at ${instance.address} differs from the instance the bridge recorded`,
    );
  }
  return true;
}

// Utility reads of the policy, the tier and the limit that the contracts hold.
function configurationReads(credentials: Contract, depositAuth: Contract, portal: string) {
  const read = async (call: { simulate: (options: { from: typeof NO_FROM }) => Promise<{ result: unknown }> }) =>
    (await call.simulate({ from: NO_FROM })).result;
  return {
    // The excluded countries of policy 0. A policy that does not exist has none.
    excluded: async () =>
      (
        ((await read(method(credentials, 'get_excluded_nationalities')(verificationPolicyId)).catch(() => [])) ??
          []) as bigint[]
      ).map(Number),
    tier: async () =>
      Number(await read(method(depositAuth, 'get_tier_count')())) > verificationTier
        ? (record(await read(method(depositAuth, 'get_tier')(verificationTier)), 'DepositAuth tier') as {
            credentials: AztecAddress;
            policy_id: bigint | number;
          })
        : undefined,
    // The limit of tier 0 at the Portal, or 0 when it is not set.
    limit: async () =>
      BigInt((await read(method(depositAuth, 'get_limit')(verificationTier, EthAddress.fromString(portal)))) as bigint),
  };
}

// Sends the transactions that the L2 contracts of a verified bridge still need, and gives their record once every one
// is checkpointed. The first transaction publishes ZkPassportCredentials and creates its policy. The second publishes
// DepositAuth, adds the tier and sets its limit at the Portal. A rerun completes only what an earlier run left out.
export async function publishVerification(request: {
  node: Node;
  wallet: EmbeddedWallet;
  from: AztecAddress;
  fee: DeployerAccount['fee'];
  built: BuiltVerification;
  expected: VerificationDeployment;
  seed: VerificationSeed;
  portal: string;
}): Promise<VerificationDeployment & { txHashes: string[] }> {
  const { node, wallet, from, built, expected, seed, portal } = request;
  requireValue(
    from.toString().toLowerCase() === expected.owner.toLowerCase(),
    `the L2 deployer account ${from} is not the owner ${expected.owner} of the bridge's L2 contracts`,
  );
  const deploy = (name: Name) =>
    Contract.deploy(wallet, built[name].artifact, constructorArgs(name, expected.owner, seed), undefined, {
      salt: Fr.fromString(expected[name].salt),
      universalDeploy: true,
    });
  const credentialsDeploy = deploy('credentials');
  const depositAuthDeploy = deploy('depositAuth');
  for (const [name, method] of [
    ['credentials', credentialsDeploy],
    ['depositAuth', depositAuthDeploy],
  ] as const) {
    const instance = await method.getInstance();
    requireValue(
      instance.address.toString().toLowerCase() === expected[name].address.toLowerCase(),
      `${contracts[name].name} would deploy at ${instance.address}, not at ${expected[name].address}`,
    );
  }
  const credentials = await credentialsDeploy.register();
  const depositAuth = await depositAuthDeploy.register();
  // The deploy calls of a contract whose constructor has not run, or none. Anyone can publish the instance of a
  // universal deploy without its constructor, so the deploy publishes the instance only when it is not published.
  const deployCalls = async (name: Name, deployMethod: typeof credentialsDeploy) => {
    const metadata = await wallet.getContractMetadata(AztecAddress.fromStringUnsafe(expected[name].address));
    return metadata.initializationStatus === ContractInitializationStatus.INITIALIZED
      ? []
      : [await deployMethod.request({ skipInstancePublication: metadata.isContractPublished })];
  };
  const codes = countryCodes(seed.policy.excludedCountries);
  const { policy } = seed;
  const createPolicy = () =>
    method(credentials, 'create_policy')(
      verificationPolicyId,
      BigInt(policy.duration),
      policy.enforceUniqueness,
      BigInt(policy.bindingPeriod),
      new Fr(BigInt(policy.identityNamespace)),
      codes,
    );
  const addTier = () =>
    method(depositAuth, 'add_tier')(verificationTier, {
      credentials: credentials.address,
      policy_id: verificationPolicyId,
    });
  const setLimit = () =>
    method(depositAuth, 'set_limit')(verificationTier, EthAddress.fromString(portal), BigInt(expected.depositLimit));

  const timeoutSeconds = 1800;
  const send = async (calls: ConstructorParameters<typeof BatchCall>[1]) => {
    const { receipt } = await new BatchCall(wallet, calls).send({
      from,
      fee: request.fee,
      wait: { waitForStatus: TxStatus.CHECKPOINTED, timeout: timeoutSeconds },
    });
    return receipt.txHash.toString();
  };

  const reads = configurationReads(credentials, depositAuth, portal);
  const txHashes: string[] = [];
  const credentialsDeployCalls = await deployCalls('credentials', credentialsDeploy);
  if (credentialsDeployCalls.length > 0) txHashes.push(await send([...credentialsDeployCalls, createPolicy()]));
  else if ((await reads.excluded()).every(code => code === 0)) txHashes.push(await send([createPolicy()]));
  const depositAuthDeployCalls = await deployCalls('depositAuth', depositAuthDeploy);
  if (depositAuthDeployCalls.length > 0) txHashes.push(await send([...depositAuthDeployCalls, addTier(), setLimit()]));
  else {
    const calls = [
      ...((await reads.tier()) === undefined ? [addTier()] : []),
      ...((await reads.limit()) === 0n ? [setLimit()] : []),
    ];
    if (calls.length > 0) txHashes.push(await send(calls));
  }

  // A run after an earlier one sent the transactions can see them before they are checkpointed.
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (!(await verifyPublishedVerification(node, expected))) {
    requireValue(Date.now() < deadline, `the L2 contracts of the verified bridge are not checkpointed`);
    await sleep(12_000);
  }
  requireValue(
    isDeepStrictEqual(await reads.excluded(), codes),
    'ZkPassportCredentials policy 0 excludes other countries',
  );
  const tier = await reads.tier();
  requireValue(
    tier !== undefined &&
      tier.credentials.toString().toLowerCase() === expected.credentials.address.toLowerCase() &&
      Number(tier.policy_id) === verificationPolicyId,
    'DepositAuth tier 0 is not a credential of ZkPassportCredentials policy 0',
  );
  requireValue(
    (await reads.limit()) === BigInt(expected.depositLimit),
    'DepositAuth tier 0 has another limit at the Portal',
  );
  return { ...expected, txHashes };
}
