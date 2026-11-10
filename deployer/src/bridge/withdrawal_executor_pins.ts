import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  type Abi,
  type Hex,
  encodeDeployData,
  getContractAddress,
  keccak256,
  pad,
  stringToHex,
  toHex,
} from 'viem';

import { address, bytes32, parseJson, record, requireValue, root, stringField } from '../lib/commands.js';

// Etherplan's bundled atomic CREATE2 factory. Etherplan deploys every contract with a salt through it.
export const create2Factory = '0x4e59b44847b379578588920cA78FbF26c0B4956C';

const artifacts = 'dist/l1_contracts/artifacts';
const decimal = /^(0|[1-9][0-9]*)$/;

// The immutables of each contract in the order of their declarations. The compiler gives the AST IDs in source
// order, so the sorted IDs of `immutableReferences` match these names. Each bridge deploys both executors, with the
// same constructor inputs. Each executor creates its own subsidy: the plain executor a PlainWithdrawalSubsidy, and
// the stablecoin executor a StablecoinWithdrawalSubsidy.
const executors = {
  plainWithdrawalExecutor: {
    artifact: 'PlainWithdrawalExecutor.sol/PlainWithdrawalExecutor.json',
    immutables: ['PORTAL', 'ASSET', 'FEE', 'BENEFICIARY', 'SUBSIDY'],
    subsidy: {
      artifact: 'PlainWithdrawalSubsidy.sol/PlainWithdrawalSubsidy.json',
      immutables: ['EXECUTOR', 'TOKEN', 'TOKEN_DECIMALS', 'PRICE_FEED'],
    },
  },
  stablecoinWithdrawalExecutor: {
    artifact: 'StablecoinWithdrawalExecutor.sol/StablecoinWithdrawalExecutor.json',
    immutables: ['PORTAL', 'ASSET', 'FEE', 'BENEFICIARY', 'SUBSIDY', 'PRICE_FEED'],
    subsidy: {
      artifact: 'StablecoinWithdrawalSubsidy.sol/StablecoinWithdrawalSubsidy.json',
      immutables: ['PORTAL', 'EXECUTOR', 'OPERATION_EXECUTOR_CODEHASH', 'TOKEN', 'TOKEN_DECIMALS', 'PRICE_FEED'],
    },
  },
} as const;

// The stablecoin withdrawal subsidy trusts the relays of every contract that runs this code. The OperationExecutor has
// no immutables, so its built runtime is the code that every channel deploys.
const operationExecutorArtifact = 'OperationExecutor.sol/OperationExecutor.json';

// The Etherplan contract name of each withdrawal executor of the bridge project.
export type WithdrawalExecutorName = keyof typeof executors;
export const withdrawalExecutorNames = Object.keys(executors) as WithdrawalExecutorName[];

export type FpcFunderInputs = {
  chainId: number;
  registry: string;
  rollupVersion: string;
  l2Beneficiary: string;
};

// The constructor inputs of the withdrawal executor and the state that its constructor reads. `asset` is the Portal
// underlying: the token that the executor pays out and that its subsidy holds. `beneficiary` receives the fee.
export type WithdrawalExecutorInputs = BridgeWithdrawalExecutorInputs & { beneficiary: string };

// The fee beneficiary is unknown until the bridge L1 contracts are built.
export type BridgeWithdrawalExecutorInputs = {
  mixer: string;
  portal: string;
  owner: string;
  priceFeed: string;
  asset: string;
  assetDecimals: number;
  fee: string;
};

// The pins that Etherplan commits to before it signs the executor deployment.
export type WithdrawalExecutorPins = {
  salt: string;
  initcodeHash: string;
  executor: string;
  executorCodeHash: string;
  subsidy: string;
  subsidyCodeHash: string;
};

// The pins of every withdrawal executor of the bridge.
export type BridgeWithdrawalExecutorPins = Record<WithdrawalExecutorName, WithdrawalExecutorPins>;

type Artifact = {
  abi: Abi;
  bytecode: Hex;
  runtime: Hex;
  references: Record<string, { start: number; length: number }[]>;
};

function readArtifact(file: string): Artifact {
  const compiled = record(parseJson(readFileSync(path.join(root, artifacts, file)), file), file);
  const hexCode = /^0x([0-9a-fA-F]{2})+$/;
  const deployed = record(compiled.deployedBytecode, `${file} deployedBytecode`);
  requireValue(Array.isArray(compiled.abi), `${file} has no ABI`);
  return {
    abi: compiled.abi as Abi,
    bytecode: stringField(record(compiled.bytecode, `${file} bytecode`).object, `${file} initcode`, hexCode) as Hex,
    runtime: stringField(deployed.object, `${file} runtime`, hexCode) as Hex,
    references: record(deployed.immutableReferences ?? {}, `${file} immutable references`) as Artifact['references'],
  };
}

// Writes each immutable value into every place that the compiler marked for it, and hashes the result.
function runtimeCodeHash(artifact: Artifact, names: readonly string[], values: Record<string, Hex>): string {
  const ids = Object.keys(artifact.references).sort((a, b) => Number(a) - Number(b));
  requireValue(ids.length === names.length, `the artifact has ${ids.length} immutables, not ${names.length}`);
  const code = Buffer.from(artifact.runtime.slice(2), 'hex');
  ids.forEach((id, index) => {
    const name = names[index]!;
    requireValue(
      artifact.abi.some(item => item.type === 'function' && item.name === name && item.inputs.length === 0),
      `the artifact has no ${name} getter`,
    );
    const word = Buffer.from(values[name]!.slice(2), 'hex');
    requireValue(word.length === 32, `${name} is not one word`);
    for (const { start, length } of artifact.references[id]!) {
      requireValue(length === 32 && start + 32 <= code.length, `invalid immutable reference of ${name}`);
      requireValue(code.subarray(start, start + 32).every(byte => byte === 0), `${name} placeholder is not empty`);
      word.copy(code, start);
    }
  });
  return keccak256(code);
}

const word = (value: string | number | bigint) => (typeof value === 'string' ? pad(value as Hex) : pad(toHex(value)));

function validateInputs(inputs: WithdrawalExecutorInputs): void {
  requireValue(/^[!-~]+$/.test(inputs.mixer), 'invalid Etherplan mixer');
  requireValue(
    Number.isInteger(inputs.assetDecimals) && inputs.assetDecimals >= 0 && inputs.assetDecimals <= 255,
    'invalid asset decimals',
  );
  for (const value of [inputs.portal, inputs.owner, inputs.priceFeed, inputs.asset, inputs.beneficiary])
    stringField(value, 'withdrawal executor input address', address);
  requireValue(decimal.test(inputs.fee), 'invalid withdrawal fee');
}

export function fpcFunderAddress(inputs: BridgeWithdrawalExecutorInputs, funder: FpcFunderInputs): string {
  const name = funder.chainId === 1 ? 'FPCFunderDAI' : 'FPCFunderTestnet';
  const artifact = readArtifact(`${name}.sol/${name}.json`);
  const initcode = encodeDeployData({
    abi: artifact.abi,
    bytecode: artifact.bytecode,
    args: [
      funder.registry,
      BigInt(funder.rollupVersion),
      funder.l2Beneficiary,
      funder.chainId === 1 ? inputs.priceFeed : inputs.asset,
    ],
  });
  const salt = keccak256(stringToHex(inputs.mixer));
  return getContractAddress({ opcode: 'CREATE2', from: create2Factory, salt, bytecode: initcode });
}

export function resolveWithdrawalExecutorInputs(
  inputs: BridgeWithdrawalExecutorInputs,
  beneficiary: string,
): WithdrawalExecutorInputs {
  return { ...inputs, beneficiary };
}

// The executor initcode with its constructor arguments, as Etherplan sends it to the CREATE2 factory. Both executors
// take the same constructor arguments.
export function withdrawalExecutorInitcode(inputs: WithdrawalExecutorInputs, name: WithdrawalExecutorName): Hex {
  validateInputs(inputs);
  const artifact = readArtifact(executors[name].artifact);
  const args = [inputs.portal, BigInt(inputs.fee), inputs.beneficiary, inputs.owner, inputs.priceFeed];
  return encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode, args });
}

// Computes the executor and subsidy pins offline from the built artifacts and the constructor inputs. Etherplan
// derives the salt from the mixer and deploys through its CREATE2 factory. The executor constructor creates the
// subsidy with its first CREATE, so the subsidy is at CREATE(executor, 1).
export function computeWithdrawalExecutorPins(
  inputs: WithdrawalExecutorInputs,
  name: WithdrawalExecutorName,
): WithdrawalExecutorPins {
  const initcode = withdrawalExecutorInitcode(inputs, name);
  const executorContract = executors[name];
  const executorArtifact = readArtifact(executorContract.artifact);
  const subsidyArtifact = readArtifact(executorContract.subsidy.artifact);
  const salt = keccak256(stringToHex(inputs.mixer));
  const executor = getContractAddress({ opcode: 'CREATE2', from: create2Factory, salt, bytecode: initcode });
  const subsidy = getContractAddress({ opcode: 'CREATE', from: executor, nonce: 1n });
  const executorValues: Record<string, Hex> = {
    PORTAL: word(inputs.portal),
    ASSET: word(inputs.asset),
    SUBSIDY: word(subsidy),
    FEE: word(BigInt(inputs.fee)),
    BENEFICIARY: word(inputs.beneficiary),
    PRICE_FEED: word(inputs.priceFeed),
  };
  const subsidyValues: Record<string, Hex> = {
    PORTAL: word(inputs.portal),
    EXECUTOR: word(executor),
    OPERATION_EXECUTOR_CODEHASH: keccak256(readArtifact(operationExecutorArtifact).runtime),
    TOKEN: word(inputs.asset),
    TOKEN_DECIMALS: word(inputs.assetDecimals),
    PRICE_FEED: word(inputs.priceFeed),
  };
  return {
    salt,
    initcodeHash: keccak256(initcode),
    executor,
    executorCodeHash: runtimeCodeHash(executorArtifact, executorContract.immutables, executorValues),
    subsidy,
    subsidyCodeHash: runtimeCodeHash(subsidyArtifact, executorContract.subsidy.immutables, subsidyValues),
  };
}

export function computeBridgeWithdrawalExecutorPins(inputs: WithdrawalExecutorInputs): BridgeWithdrawalExecutorPins {
  return Object.fromEntries(
    withdrawalExecutorNames.map(name => [name, computeWithdrawalExecutorPins(inputs, name)]),
  ) as BridgeWithdrawalExecutorPins;
}

export function parseBridgeWithdrawalExecutorInputs(value: unknown): BridgeWithdrawalExecutorInputs {
  const inputs = record(value, 'withdrawal executor inputs');
  const fields = ['mixer', 'portal', 'owner', 'priceFeed', 'asset', 'assetDecimals', 'fee'];
  requireValue(
    Object.keys(inputs).length === fields.length && fields.every(field => field in inputs),
    'withdrawal executor inputs have missing or unexpected fields',
  );
  return {
    mixer: stringField(inputs.mixer, 'mixer'),
    portal: stringField(inputs.portal, 'portal', address),
    owner: stringField(inputs.owner, 'owner', address),
    priceFeed: stringField(inputs.priceFeed, 'price feed', address),
    asset: stringField(inputs.asset, 'asset', address),
    assetDecimals: inputs.assetDecimals as number,
    fee: stringField(inputs.fee, 'withdrawal fee', decimal),
  };
}

export function parseFpcFunderInputs(value: unknown): FpcFunderInputs {
  const funder = record(value, 'FPC funder inputs');
  const fields = ['chainId', 'registry', 'rollupVersion', 'l2Beneficiary'];
  requireValue(
    Object.keys(funder).length === fields.length && fields.every(field => field in funder),
    'FPC funder inputs have missing or unexpected fields',
  );
  requireValue(Number.isSafeInteger(funder.chainId) && (funder.chainId as number) > 0, 'invalid FPC funder chain ID');
  return {
    chainId: funder.chainId as number,
    registry: stringField(funder.registry, 'FPC funder registry', address),
    rollupVersion: stringField(funder.rollupVersion, 'FPC funder rollup version', decimal),
    l2Beneficiary: stringField(funder.l2Beneficiary, 'FPC funder L2 beneficiary', bytes32),
  };
}

export function parseBridgeWithdrawalExecutorPins(value: unknown): BridgeWithdrawalExecutorPins {
  const pins = record(value, 'withdrawal executor pins');
  requireValue(
    Object.keys(pins).length === withdrawalExecutorNames.length && withdrawalExecutorNames.every(name => name in pins),
    'withdrawal executor pins have missing or unexpected executors',
  );
  return Object.fromEntries(
    withdrawalExecutorNames.map(name => [name, parseWithdrawalExecutorPins(pins[name], name)]),
  ) as BridgeWithdrawalExecutorPins;
}

function parseWithdrawalExecutorPins(value: unknown, name: WithdrawalExecutorName): WithdrawalExecutorPins {
  const pins = record(value, `${name} pins`);
  return {
    salt: stringField(pins.salt, 'executor salt', bytes32),
    initcodeHash: stringField(pins.initcodeHash, 'executor initcode hash', bytes32),
    executor: stringField(pins.executor, 'executor address', address),
    executorCodeHash: stringField(pins.executorCodeHash, 'executor code hash', bytes32),
    subsidy: stringField(pins.subsidy, 'subsidy address', address),
    subsidyCodeHash: stringField(pins.subsidyCodeHash, 'subsidy code hash', bytes32),
  };
}

// withdrawal_executor_pins INPUTS_JSON: prints the pins of each executor, by its Etherplan contract name, for the
// `withdrawalExecutor` inputs that prepare_bridge_inputs wrote. Build the bridge L1 contracts first.
export function withdrawalExecutorPinsCommand(args: string[]): void {
  const [file, ...extra] = args;
  requireValue(file && extra.length === 0, 'usage: withdrawal_executor_pins INPUTS_JSON');
  const inputs = record(parseJson(readFileSync(file), 'bridge inputs'), 'bridge inputs');
  const prepared = parseBridgeWithdrawalExecutorInputs(inputs.withdrawalExecutor);
  const executor = resolveWithdrawalExecutorInputs(
    prepared,
    fpcFunderAddress(prepared, parseFpcFunderInputs(inputs.fpcFunder)),
  );
  console.log(JSON.stringify(computeBridgeWithdrawalExecutorPins(executor)));
}

// Requires the saved bridge plan to deploy each withdrawal executor exactly where, and as, its pins expect.
export function requireBridgePlanMatchesPins(plan: Record<string, unknown>, pins: BridgeWithdrawalExecutorPins): void {
  for (const name of withdrawalExecutorNames) requireBridgePlanMatchesExecutorPins(plan, name, pins[name]);
}

function requireBridgePlanMatchesExecutorPins(
  plan: Record<string, unknown>,
  name: WithdrawalExecutorName,
  pins: WithdrawalExecutorPins,
): void {
  requireValue(Array.isArray(plan.resources), 'Etherplan plan has no resource list');
  const resource = plan.resources
    .map(value => record(value, 'planned resource'))
    .find(value => value.id === `contract:${name}`);
  requireValue(resource, `bridge plan omits contract:${name}`);
  const created = Array.isArray(resource.createdCode)
    ? resource.createdCode.map(value => record(value, 'created code'))
    : [];
  const same = (value: unknown, expected: string) => String(value).toLowerCase() === expected.toLowerCase();
  requireValue(same(resource.address, pins.executor), `bridge plan places ${name} elsewhere`);
  if (resource.action !== 'deploy') return;
  requireValue(
    resource.creationProofMode === 'pinned-runtime' &&
      same(resource.salt, pins.salt) &&
      same(resource.initcodeHash, pins.initcodeHash) &&
      same(resource.expectedCodeHash, pins.executorCodeHash) &&
      created.length === 1 &&
      created[0]!.getter === 'SUBSIDY' &&
      created[0]!.createNonce === 1 &&
      same(created[0]!.address, pins.subsidy) &&
      same(created[0]!.codeHash, pins.subsidyCodeHash),
    `bridge plan differs from the computed ${name} pins`,
  );
}

// check_withdrawal_executor_plan PLAN_JSON PINS_JSON
export function checkWithdrawalExecutorPlan(args: string[]): void {
  const [planFile, pinsFile, ...extra] = args;
  requireValue(planFile && pinsFile && extra.length === 0, 'usage: check_withdrawal_executor_plan PLAN_JSON PINS_JSON');
  const plan = record(parseJson(readFileSync(planFile), 'bridge plan'), 'bridge plan');
  const pins = parseBridgeWithdrawalExecutorPins(parseJson(readFileSync(pinsFile), 'withdrawal executor pins'));
  requireBridgePlanMatchesPins(plan, pins);
  for (const name of withdrawalExecutorNames)
    console.log(`Bridge plan places ${name} at ${pins[name].executor} and its subsidy at ${pins[name].subsidy}`);
}
