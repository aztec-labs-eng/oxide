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
// order, so the sorted IDs of `immutableReferences` match these names.
const contracts = {
  plain: {
    artifact: 'PlainWithdrawalExecutor.sol/PlainWithdrawalExecutor.json',
    immutables: ['PORTAL', 'ASSET', 'FEE', 'BENEFICIARY', 'SUBSIDY'],
  },
  sky: {
    artifact: 'SkyWithdrawalExecutor.sol/SkyWithdrawalExecutor.json',
    immutables: ['PORTAL', 'ASSET', 'USDS', 'SUSDS', 'DAI_USDS', 'SUBSIDY'],
  },
  subsidy: {
    artifact: 'PlainWithdrawalSubsidy.sol/PlainWithdrawalSubsidy.json',
    immutables: ['EXECUTOR', 'TOKEN', 'TOKEN_DECIMALS', 'PRICE_FEED'],
  },
} as const;

export type SkyRoute = { dai: string; usds: string; sUsds: string; daiUsds: string };

export type FpcFunderInputs = {
  chainId: number;
  registry: string;
  rollupVersion: string;
  l2Beneficiary: string;
};

export type PlainExecutorFee = { fee: string; beneficiary: string };

// The constructor inputs of the withdrawal executor and the state that its constructor reads. `asset` is the token
// that the executor pays out and that its subsidy holds: the Portal underlying for a plain bridge, DAI for Sky.
export type WithdrawalExecutorInputs = PlainExecutorInputs<PlainExecutorFee> | SkyExecutorInputs;

// The fee beneficiary is unknown until the bridge L1 contracts are built.
export type BridgeWithdrawalExecutorInputs = PlainExecutorInputs<{ fee: string }> | SkyExecutorInputs;

type ExecutorFields = {
  mixer: string;
  portal: string;
  owner: string;
  priceFeed: string;
  asset: string;
  assetDecimals: number;
};
type PlainExecutorInputs<TFee> = ExecutorFields & { kind: 'plain'; plain: TFee; sky: null };
type SkyExecutorInputs = ExecutorFields & { kind: 'sky'; plain: null; sky: SkyRoute };

// The pins that Etherplan commits to before it signs the executor deployment.
export type WithdrawalExecutorPins = {
  kind: 'plain' | 'sky';
  salt: string;
  initcodeHash: string;
  executor: string;
  executorCodeHash: string;
  subsidy: string;
  subsidyCodeHash: string;
};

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
  requireValue(inputs.kind === 'plain' || inputs.kind === 'sky', 'invalid withdrawal executor kind');
  requireValue((inputs.kind === 'sky') === (inputs.sky !== null), 'only a Sky executor has a Sky route');
  requireValue(/^[!-~]+$/.test(inputs.mixer), 'invalid Etherplan mixer');
  requireValue(
    Number.isInteger(inputs.assetDecimals) && inputs.assetDecimals >= 0 && inputs.assetDecimals <= 255,
    'invalid asset decimals',
  );
  requireValue((inputs.kind === 'plain') === (inputs.plain !== null), 'only a plain executor has a fee');
  for (const value of [inputs.portal, inputs.owner, inputs.priceFeed, inputs.asset, ...Object.values(inputs.sky ?? {})])
    stringField(value, 'withdrawal executor input address', address);
  if (inputs.plain) {
    requireValue(decimal.test(inputs.plain.fee), 'invalid withdrawal fee');
    stringField(inputs.plain.beneficiary, 'withdrawal fee beneficiary', address);
  }
  if (inputs.sky) {
    requireValue(inputs.asset.toLowerCase() === inputs.sky.dai.toLowerCase(), 'a Sky executor pays out DAI');
  }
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
  if (inputs.kind === 'sky') return inputs;
  return { ...inputs, plain: { fee: inputs.plain.fee, beneficiary } };
}

// The executor initcode with its constructor arguments, as Etherplan sends it to the CREATE2 factory.
export function withdrawalExecutorInitcode(inputs: WithdrawalExecutorInputs): Hex {
  validateInputs(inputs);
  const artifact = readArtifact(contracts[inputs.kind].artifact);
  const args =
    inputs.kind === 'plain'
      ? [inputs.portal, BigInt(inputs.plain.fee), inputs.plain.beneficiary, inputs.owner, inputs.priceFeed]
      : [
          inputs.portal,
          { dai: inputs.sky.dai, usds: inputs.sky.usds, sUsds: inputs.sky.sUsds, daiUsds: inputs.sky.daiUsds },
          inputs.owner,
          inputs.priceFeed,
        ];
  return encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode, args });
}

// Computes the executor and subsidy pins offline from the built artifacts and the constructor inputs. Etherplan
// derives the salt from the mixer and deploys through its CREATE2 factory. The executor constructor creates the
// subsidy with its first CREATE, so the subsidy is at CREATE(executor, 1).
export function computeWithdrawalExecutorPins(inputs: WithdrawalExecutorInputs): WithdrawalExecutorPins {
  const initcode = withdrawalExecutorInitcode(inputs);
  const executorContract = contracts[inputs.kind];
  const executorArtifact = readArtifact(executorContract.artifact);
  const subsidyArtifact = readArtifact(contracts.subsidy.artifact);
  const salt = keccak256(stringToHex(inputs.mixer));
  const executor = getContractAddress({ opcode: 'CREATE2', from: create2Factory, salt, bytecode: initcode });
  const subsidy = getContractAddress({ opcode: 'CREATE', from: executor, nonce: 1n });
  const executorValues: Record<string, Hex> = {
    PORTAL: word(inputs.portal),
    ASSET: word(inputs.asset),
    SUBSIDY: word(subsidy),
    ...(inputs.kind === 'plain'
      ? { FEE: word(BigInt(inputs.plain.fee)), BENEFICIARY: word(inputs.plain.beneficiary) }
      : { USDS: word(inputs.sky.usds), SUSDS: word(inputs.sky.sUsds), DAI_USDS: word(inputs.sky.daiUsds) }),
  };
  const subsidyValues: Record<string, Hex> = {
    EXECUTOR: word(executor),
    TOKEN: word(inputs.asset),
    TOKEN_DECIMALS: word(inputs.assetDecimals),
    PRICE_FEED: word(inputs.priceFeed),
  };
  return {
    kind: inputs.kind,
    salt,
    initcodeHash: keccak256(initcode),
    executor,
    executorCodeHash: runtimeCodeHash(executorArtifact, executorContract.immutables, executorValues),
    subsidy,
    subsidyCodeHash: runtimeCodeHash(subsidyArtifact, contracts.subsidy.immutables, subsidyValues),
  };
}

export function parseBridgeWithdrawalExecutorInputs(value: unknown): BridgeWithdrawalExecutorInputs {
  const inputs = record(value, 'withdrawal executor inputs');
  const fields = ['kind', 'mixer', 'portal', 'owner', 'priceFeed', 'asset', 'assetDecimals', 'plain', 'sky'];
  requireValue(
    Object.keys(inputs).length === fields.length && fields.every(field => field in inputs),
    'withdrawal executor inputs have missing or unexpected fields',
  );
  requireValue(inputs.kind === 'plain' || inputs.kind === 'sky', 'invalid withdrawal executor kind');
  const route = inputs.sky === null ? null : record(inputs.sky, 'Sky route');
  const routeFields = ['dai', 'usds', 'sUsds', 'daiUsds'];
  requireValue(
    route === null || (Object.keys(route).length === 4 && routeFields.every(key => key in route)),
    'Sky route has missing or unexpected fields',
  );
  const plain = inputs.plain === null ? null : record(inputs.plain, 'plain executor fee');
  requireValue(
    plain === null || (Object.keys(plain).length === 1 && 'fee' in plain),
    'plain executor fee has missing or unexpected fields',
  );
  return {
    kind: inputs.kind,
    mixer: stringField(inputs.mixer, 'mixer'),
    portal: stringField(inputs.portal, 'portal', address),
    owner: stringField(inputs.owner, 'owner', address),
    priceFeed: stringField(inputs.priceFeed, 'price feed', address),
    asset: stringField(inputs.asset, 'asset', address),
    assetDecimals: inputs.assetDecimals as number,
    plain: plain === null ? null : { fee: stringField(plain.fee, 'withdrawal fee', decimal) },
    sky:
      route === null
        ? null
        : {
            dai: stringField(route.dai, 'Sky DAI', address),
            usds: stringField(route.usds, 'Sky USDS', address),
            sUsds: stringField(route.sUsds, 'Sky sUSDS', address),
            daiUsds: stringField(route.daiUsds, 'Sky DaiUsds', address),
          },
  } as BridgeWithdrawalExecutorInputs;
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

export function parseWithdrawalExecutorPins(value: unknown): WithdrawalExecutorPins {
  const pins = record(value, 'withdrawal executor pins');
  requireValue(pins.kind === 'plain' || pins.kind === 'sky', 'invalid withdrawal executor kind');
  return {
    kind: pins.kind,
    salt: stringField(pins.salt, 'executor salt', bytes32),
    initcodeHash: stringField(pins.initcodeHash, 'executor initcode hash', bytes32),
    executor: stringField(pins.executor, 'executor address', address),
    executorCodeHash: stringField(pins.executorCodeHash, 'executor code hash', bytes32),
    subsidy: stringField(pins.subsidy, 'subsidy address', address),
    subsidyCodeHash: stringField(pins.subsidyCodeHash, 'subsidy code hash', bytes32),
  };
}

// withdrawal_executor_pins INPUTS_JSON: prints the pins for the `withdrawalExecutor` inputs that
// prepare_bridge_inputs wrote. Build the bridge L1 contracts first.
export function withdrawalExecutorPinsCommand(args: string[]): void {
  const [file, ...extra] = args;
  requireValue(file && extra.length === 0, 'usage: withdrawal_executor_pins INPUTS_JSON');
  const inputs = record(parseJson(readFileSync(file), 'bridge inputs'), 'bridge inputs');
  const prepared = parseBridgeWithdrawalExecutorInputs(inputs.withdrawalExecutor);
  const executor =
    prepared.kind === 'plain'
      ? resolveWithdrawalExecutorInputs(prepared, fpcFunderAddress(prepared, parseFpcFunderInputs(inputs.fpcFunder)))
      : prepared;
  console.log(JSON.stringify(computeWithdrawalExecutorPins(executor)));
}

// Requires the saved bridge plan to deploy the withdrawal executor exactly where, and as, the pins expect.
export function requireBridgePlanMatchesPins(plan: Record<string, unknown>, pins: WithdrawalExecutorPins): void {
  requireValue(Array.isArray(plan.resources), 'Etherplan plan has no resource list');
  const resource = plan.resources
    .map(value => record(value, 'planned resource'))
    .find(value => value.id === 'contract:plainWithdrawalExecutor');
  requireValue(resource, 'bridge plan omits contract:plainWithdrawalExecutor');
  const created = Array.isArray(resource.createdCode)
    ? resource.createdCode.map(value => record(value, 'created code'))
    : [];
  const same = (value: unknown, expected: string) => String(value).toLowerCase() === expected.toLowerCase();
  requireValue(same(resource.address, pins.executor), 'bridge plan places the withdrawal executor elsewhere');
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
    'bridge plan differs from the computed withdrawal executor pins',
  );
}

// check_withdrawal_executor_plan PLAN_JSON PINS_JSON
export function checkWithdrawalExecutorPlan(args: string[]): void {
  const [planFile, pinsFile, ...extra] = args;
  requireValue(planFile && pinsFile && extra.length === 0, 'usage: check_withdrawal_executor_plan PLAN_JSON PINS_JSON');
  const plan = record(parseJson(readFileSync(planFile), 'bridge plan'), 'bridge plan');
  const pins = parseWithdrawalExecutorPins(parseJson(readFileSync(pinsFile), 'withdrawal executor pins'));
  requireBridgePlanMatchesPins(plan, pins);
  console.log(`Bridge plan places the withdrawal executor at ${pins.executor} and its subsidy at ${pins.subsidy}`);
}
