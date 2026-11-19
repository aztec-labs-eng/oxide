import { type NoirCompiledContract, loadContractArtifact } from '@aztec-labs/aztec.js/abi';
import { getContractClassFromArtifact } from '@aztec-labs/stdlib/contract';

import {
  type PreparedResource,
  compileProjectFile,
  graph,
  loadArtifacts,
  loadProject,
  prepareResources,
  transactionFor,
} from 'etherplan';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createPublicClient, createTestClient, http, keccak256 } from 'viem';

import { verifyCheckpointedL2Token } from '../bridge/check_checkpointed_l2_token.js';
import { readSeedDocument } from '../bridge/parse_bridge_seed.js';
import { simulatePortal } from '../bridge/portal_pins.js';
import { parseTokenImmutables, predictTokenInstance } from '../bridge/token_immutables.js';
import {
  computeWithdrawalExecutorPins,
  fpcFunderAddress,
  parseBridgeWithdrawalExecutorInputs,
  parseFpcFunderInputs,
} from '../bridge/withdrawal_executor_pins.js';
import { compileSpec } from '../feature/etherplan_spec.js';
import { computeFeaturePins, pinVariables } from '../feature/feature_pins.js';
import { declaredVariables, readFeatureSeedFile } from '../feature/feature_seed.js';
import { type FeatureBridgeInputs, featureVariables } from '../feature/prepare_feature_inputs.js';
import {
  forwardingTableVariables,
  readForwardingTableSeed,
  rowKeyPattern,
} from '../forwarding_table/forwarding_table.js';
import { deploymentAztecNode } from '../lib/aztec_node.js';
import {
  address,
  bytes32,
  parseJson,
  record,
  requireIgnoredOutput,
  requireValue,
  root,
  run,
  stringField,
} from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { registryL2 } from '../lib/l2.js';
import { etherplanMixer, parseUnitId } from '../lib/unit_id.js';
import { ethpvars, nameOwner } from '../names/common.js';
import { nameCoreRows, readNameCoreSeed } from '../names/name_core.js';
import { connectRootUnits, rootUnitKey } from './root_connections.js';
import { type RootUnit, writeRootProject } from './root_project.js';
import { checkUnitOwnership } from './unit_writer.js';

type Json = Record<string, unknown>;
type Unit = RootUnit & {
  key: string;
  project: string;
  id: string;
  workspace: string;
  varFiles: string[];
  vars: string[];
  resources: PreparedResource[];
};
type BridgeBinding = FeatureBridgeInputs & {
  id: string;
  runtime: string;
  document: ReturnType<typeof readSeedDocument>;
};
const json = (file: string): Json => record(parseJson(readFileSync(file), file), file);
const save = (file: string, value: unknown) =>
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
const cli = (...args: string[]) => run(process.execPath, [path.join(root, 'deployer/dist/cli.js'), ...args]).stdout;
const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

// Verify the off-chain inputs, then assemble every selected L1 module into one root.
export async function prepareDeploymentBundle(args: string[]): Promise<void> {
  const [requestFile, outputDirectory, bucket, ...extra] = args;
  requireValue(
    requestFile && outputDirectory && bucket && extra.length === 0,
    'usage: prepare_deployment_bundle REQUEST_JSON OUTPUT_DIR RELEASE_BUCKET',
  );
  const request = json(requestFile);
  const { name: environment, chain } = deployEnvironment();
  const directory = requireIgnoredOutput(outputDirectory, 'deployment bundle directory');
  mkdirSync(directory, { recursive: true });
  const owner = stringField(process.env.PORTAL_OWNER, 'PORTAL_OWNER', address);
  const factoryId = parseUnitId('bridgeFactory', request.bridgeFactoryId);
  const bridgeIds = record(request.bridges ?? {}, 'bridges');
  requireValue(
    Object.keys(bridgeIds).every(key => rowKeyPattern.test(key)),
    'invalid prepared bridge key',
  );
  const featureIds = request.features ?? [];
  requireValue(Array.isArray(featureIds) && featureIds.every(id => typeof id === 'string'), 'invalid feature IDs');
  const units: Unit[] = [];
  const gates: Json = {};
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const l1 = createPublicClient({ transport: http(rpc) });
  requireValue(
    (await l1.getChainId()) === chain.chainId && same((await l1.getBlock({ blockNumber: 0n })).hash, chain.genesisHash),
    'preparation RPC belongs to another chain',
  );
  const output = (id: string, file: string) => {
    const unitDirectory = path.join(directory, id);
    mkdirSync(unitDirectory, { recursive: true });
    return path.join(unitDirectory, file);
  };
  async function add(
    project: string,
    id: string,
    values: Json,
    vars: string[] = [],
    extraFiles: string[] = [],
    extraSource?: string,
  ): Promise<Unit> {
    const projectDirectory = path.join(root, 'etherplan', project);
    const file = output(`${project.replaceAll('/', '-')}-${id}`, 'variables.ethpvars');
    const declared = declaredVariables(projectDirectory);
    writeFileSync(file, ethpvars(Object.fromEntries(Object.entries(values).filter(([name]) => declared.has(name)))), {
      mode: 0o600,
    });
    return addFile(project, id, file, vars, extraFiles, extraSource);
  }

  async function addFile(
    project: string,
    id: string,
    file: string,
    vars: string[] = [],
    extraFiles: string[] = [],
    extraSource?: string,
  ) {
    const projectDirectory = path.join(root, 'etherplan', project);
    let source = projectDirectory;
    if (extraSource) {
      source = path.dirname(output(`${project.replaceAll('/', '-')}-${id}`, 'source/main.ethp'));
      for (const name of readdirSync(projectDirectory).filter(name => name.endsWith('.ethp') && name !== 'rows.ethp'))
        writeFileSync(path.join(source, name), readFileSync(path.join(projectDirectory, name)));
      writeFileSync(path.join(source, 'rows.ethp'), extraSource);
    }
    const variableInputs = {
      workspace: `${environment}__${id}`,
      varFiles: [file, ...extraFiles],
      vars,
    };
    const loaded = extraSource
      ? await compileProjectFile(path.join(source, 'main.ethp'), variableInputs)
      : await loadProject(path.join(source, 'main.ethp'), variableInputs);
    const complete = loaded.spec;
    const unit: Unit = {
      key: rootUnitKey(project, id),
      directory: projectDirectory,
      values: Object.fromEntries(loaded.variables.map(variable => [variable.name, variable.value])),
      project,
      id,
      workspace: `${environment}__${id}`,
      varFiles: [file, ...extraFiles],
      vars,
      resources: extraSource
        ? []
        : prepareResources(
            complete,
            graph(complete as Parameters<typeof graph>[0]),
            await loadArtifacts(complete as Parameters<typeof graph>[0], path.join(projectDirectory, 'main.ethp')),
          ).resources,
      ...(extraSource ? { extraSource } : {}),
    };
    units.push(unit);
    return unit;
  }
  const resourceAddress = (unit: Unit, id: string) => {
    const found = unit.resources.find(row => row.id === `contract:${id}`);
    requireValue(found, `missing ${unit.id}/${id}`);
    return found.address;
  };
  {
    const file = output(factoryId, 'factory.ethpvars');
    const factoryInputs = cli('prepare_bridge_factory_inputs', factoryId, environment, file, bucket);
    const factoryInputFile = output(factoryId, 'inputs.json');
    writeFileSync(factoryInputFile, factoryInputs);
    process.env.BRIDGE_FACTORY_PREDICTION = cli(
      'predict_bridge_factory',
      factoryInputFile,
      output(factoryId, 'prediction.json'),
    );
    await addFile('bridge-factory', factoryId, file);
    if (request.accountsId) {
      const id = parseUnitId('accounts', request.accountsId),
        out = path.dirname(output(id, 'accounts.ethpvars'));
      const prepared = record(
        parseJson(cli('prepare_accounts', bucket, environment, id, out), 'prepared accounts'),
        'prepared accounts',
      );
      requireValue(prepared.adopted === false, 'shared deployment preparation requires fresh accounts');
      await addFile('accounts', id, path.join(out, 'accounts.ethpvars'), [
        `mixer=${etherplanMixer(environment, 'accounts', id)}`,
      ]);
    }
    if (request.channelId) {
      const id = parseUnitId('channel', request.channelId);
      await add('channel', id, { chainId: chain.chainId, mixer: etherplanMixer(environment, 'channel', id) });
    }
    for (const featureId of featureIds) {
      const id = parseUnitId('feature', featureId),
        seed = readFeatureSeedFile(environment, id);
      if (Object.keys(seed.bridges).length) continue;
      const l2 = registryL2(chain.registryAddress, seed.rollupVersion);
      const variables = featureVariables(
        seed,
        chain.chainId,
        etherplanMixer(environment, 'feature', id),
        owner,
        l2.rollup,
        {},
      );
      const featureDirectory = path.dirname(output(id, 'feature.ethpvars'));
      const file = path.join(featureDirectory, 'feature.ethpvars');
      writeFileSync(file, ethpvars(variables), { mode: 0o600 });
      save(path.join(featureDirectory, 'inputs.json'), {
        project: seed.project,
        workspace: `${environment}__${id}`,
        varFile: file,
      });
      cli('build_feature_l1_contracts', path.join(featureDirectory, 'inputs.json'));
      await addFile(`features/${seed.project}`, id, file);
    }
  }
  {
    const bindings: Record<string, BridgeBinding> = {};
    for (const [key, value] of Object.entries(bridgeIds)) {
      const id = parseUnitId('bridge', value);
      const file = output(id, 'bridge.ethpvars');
      const inputs = record(
        parseJson(cli('prepare_bridge_inputs', id, environment, file, bucket, factoryId), 'bridge inputs'),
        'bridge inputs',
      );
      const document = readSeedDocument(environment, id, factoryId),
        deployment = document.deployment;
      const immutables = parseTokenImmutables({
        portal: inputs.portal,
        teeRegistry: inputs.teeRegistry,
        name: inputs.tokenName,
        symbol: inputs.tokenSymbol,
        decimals: Number(inputs.tokenDecimals),
        maxNoteAmount: inputs.txAmountCap,
      });
      const compiled = JSON.parse(
        readFileSync(path.join(root, 'dist/l2_token/artifacts/OxideToken.json'), 'utf8'),
      ) as NoirCompiledContract;
      const classId = (await getContractClassFromArtifact(loadContractArtifact(compiled))).id.toString();
      const token = (await predictTokenInstance(classId, immutables)).address.toString();
      await verifyCheckpointedL2Token(deploymentAztecNode(stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL')), {
        token,
        classId,
        immutables,
        chainId: String(chain.chainId),
        rollup: stringField(inputs.rollup, 'rollup', address),
      });
      const tokenFile = output(id, 'token.json');
      save(tokenFile, { address: token, classId, immutables, locked: true, verifiedAt: 'checkpointed' });
      const factoryUnit = units.find(unit => unit.project === 'bridge-factory')!;
      const portal = await simulatePortal(inputs, token, rpc, async localRpc => {
        for (const resource of factoryUnit.resources) {
          if (resource.kind !== 'contract' || !resource.initcode) continue;
          if (run('cast', ['code', resource.address, '--rpc-url', localRpc]).stdout.trim() !== '0x') continue;
          const tx = transactionFor(resource);
          run('cast', [
            'send',
            tx.to,
            tx.data,
            '--rpc-url',
            localRpc,
            '--private-key',
            '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
          ]);
        }
      });
      const factory = record(inputs.factoryBindings, 'factory bindings');
      const creator = await add('portal', id, {
        chainId: chain.chainId,
        portalFactoryAddress: inputs.portalFactory,
        portalFactoryCodeHash: factory.portalFactoryCodeHash,
        underlyingAddress: inputs.underlying,
        portal: inputs.portal,
        l2Token: token,
        txAmountCap: inputs.txAmountCap,
        rate: inputs.rate,
        globalLimit: inputs.globalLimit,
      });
      creator.values.portalCodeHash = portal.codeHash;
      creator.extraSource = `variable "portalCodeHash" {\n type = bytes32\n}\nresource "contract" "portal" {\n artifact = "../../dist/l1_contracts/artifacts/OxidePortal.sol/OxidePortal.json"\n address = var.portal\n code_hash = var.portalCodeHash\n created_by = calls.deployPortal\n}\n`;
      gates[creator.key] = { reportFile: tokenFile, chainId: String(chain.chainId), rollup: inputs.rollup };
      const executorInputs = parseBridgeWithdrawalExecutorInputs(inputs.withdrawalExecutor);
      const funderInputs = parseFpcFunderInputs(inputs.fpcFunder);
      const beneficiary = fpcFunderAddress(executorInputs, funderInputs);
      const pins = computeWithdrawalExecutorPins({ ...executorInputs, beneficiary });
      const pinsFile = output(id, 'pins.ethpvars');
      writeFileSync(
        pinsFile,
        ethpvars({
          l2Token: token,
          portalCodeHash: portal.codeHash,
          withdrawalExecutorCodeHash: pins.executorCodeHash,
          withdrawalSubsidyCodeHash: pins.subsidyCodeHash,
          operationExecutorCodeHash: operationCodeHash(),
        }),
        { mode: 0o600 },
      );
      const bridge = await addFile('bridge', id, file, [], [pinsFile]);
      bindings[key] = {
        id,
        portal: portal.portal,
        portalCodeHash: portal.codeHash,
        runtime: portal.runtime,
        underlying: deployment.underlyingAddress,
        plainWithdrawalExecutor: resourceAddress(bridge, 'plainWithdrawalExecutor'),
        fpcFunder: resourceAddress(bridge, 'fpcFunder'),
        document,
      };
    }
    for (const featureId of featureIds) {
      const id = parseUnitId('feature', featureId),
        seed = readFeatureSeedFile(environment, id);
      if (!Object.keys(seed.bridges).length) continue;
      const bound = Object.fromEntries(
        Object.entries(seed.bridges).map(([role, key]) => {
          const binding = bindings[key];
          requireValue(binding, `feature ${id} has no bridge ${key}`);
          return [role, binding];
        }),
      );
      requireValue(
        Object.values(bound).every(binding => binding.document.deployment.rollupVersion === seed.rollupVersion),
        `feature ${id} and its prepared bridges serve different L2s`,
      );
      const l2 = registryL2(chain.registryAddress, seed.rollupVersion);
      const projectDirectory = path.join(root, 'etherplan/features', seed.project);
      const values = {
        ...featureVariables(seed, chain.chainId, etherplanMixer(environment, 'feature', id), owner, l2.rollup, bound),
        operationExecutorCodeHash: operationCodeHash(),
      };
      const file = output(id, 'feature.ethpvars');
      const declared = declaredVariables(projectDirectory);
      requireValue(
        Object.keys(seed.variables).every(name => declared.has(name)),
        `feature ${id} has undeclared variables`,
      );
      writeFileSync(file, ethpvars(Object.fromEntries(Object.entries(values).filter(([name]) => declared.has(name)))), {
        mode: 0o600,
      });
      const inputFile = output(id, 'inputs.json');
      save(inputFile, { project: seed.project, workspace: `${environment}__${id}`, varFile: file });
      cli('build_feature_l1_contracts', inputFile);
      const pins = await computeFeaturePins(
        compileSpec(projectDirectory, `${environment}__${id}`, ['--var-file', file]),
        rpc,
        async localRpc => {
          const local = createTestClient({ mode: 'anvil', transport: http(localRpc) });
          for (const bridge of Object.values(bound))
            await local.setCode({ address: bridge.portal as `0x${string}`, bytecode: bridge.runtime as `0x${string}` });
        },
      );
      const pinFile = output(id, 'pins.ethpvars');
      writeFileSync(pinFile, ethpvars(pinVariables(pins)), { mode: 0o600 });
      await addFile(`features/${seed.project}`, id, file, [], [pinFile]);
    }
    if (request.forwardingTableId) {
      const id = parseUnitId('forwardingTable', request.forwardingTableId),
        name = nameOwner(environment);
      const { seed } = readForwardingTableSeed(environment, id);
      requireValue(
        JSON.stringify(Object.keys(seed.rows).sort()) === JSON.stringify(Object.keys(bindings).sort()),
        'table rows differ from prepared bridges',
      );
      const beneficiary = bindings[seed.beneficiaryRow]!.fpcFunder;
      const rollupVersion = Object.values(bindings)[0]!.document.deployment.rollupVersion;
      requireValue(
        Object.values(bindings).every(binding => binding.document.deployment.rollupVersion === rollupVersion),
        'table bridges serve different L2s',
      );
      const table = await add('forwarding-table', id, {
        ...forwardingTableVariables(
          chain.chainId,
          name,
          rollupVersion,
          beneficiary,
          beneficiary,
          seed,
          Object.fromEntries(
            Object.entries(bindings).map(([key, binding]) => [
              key,
              { token: binding.underlying, portal: binding.portal },
            ]),
          ),
        ),
        mixer: etherplanMixer(environment, 'forwardingTable', id),
      });
      if (request.nameCoreId) {
        const coreId = parseUnitId('nameCore', request.nameCoreId);
        const accountsId = parseUnitId('accounts', request.accountsId),
          channelId = parseUnitId('channel', request.channelId);
        const accounts = units.find(unit => unit.project === 'accounts' && unit.id === accountsId),
          channel = units.find(unit => unit.project === 'channel' && unit.id === channelId);
        requireValue(accounts && channel, 'complete root requires accounts and channel');
        const core = readNameCoreSeed(environment, coreId).seed;
        const fee = Object.values(bindings).find(binding => same(binding.underlying, core.feeTokenAddress));
        requireValue(fee, 'name-core fee token has no prepared bridge');
        requireValue(same(name, String(accounts.values.owner)), 'name owner differs from accounts');
        const rows = Object.fromEntries(
          Object.entries(bindings).map(([key, binding]) => [
            key,
            {
              portal: binding.portal,
              portalCodeHash: binding.portalCodeHash,
              token: binding.underlying,
              document: binding.document,
            },
          ]),
        );
        const accountSpec = compileSpec(
          accounts.directory,
          accounts.workspace,
          accounts.varFiles
            .flatMap(file => ['--var-file', file])
            .concat(accounts.vars.flatMap(value => ['--var', value])),
        );
        for (const contract of accountSpec.contracts) contract.creationProofMode = 'pinned-runtime';
        const accountPins = await computeFeaturePins(accountSpec, rpc);
        await add(
          'name-core',
          coreId,
          {
            ...core,
            chainId: chain.chainId,
            owner: name,
            mixer: etherplanMixer(environment, 'nameCore', coreId),
            nameRegistryAddress: resourceAddress(accounts, 'nameRegistry'),
            nameRegistryCodeHash: accountPins.nameRegistry!.codeHash,
            accountFactoryAddress: resourceAddress(accounts, 'accountFactory'),
            accountFactoryCodeHash: accountPins.accountFactory!.codeHash,
            aztecRegistryAddress: chain.registryAddress,
            aztecRegistryCodeHash: chain.registryCodeHash,
            initialBeneficiary: name,
            rollupVersion,
            forwardingTableAddress: resourceAddress(table, 'forwardingTable'),
            feeTokenFunder: fee.fpcFunder,
          },
          [],
          [],
          nameCoreRows(
            rows,
            { address: resourceAddress(channel, 'operationExecutor'), codeHash: operationCodeHash() },
            core.sweepGasCeilings,
          ),
        );
      }
    }
  }
  const deploymentId = stringField(request.deploymentId, 'deploymentId', /^[a-z0-9][a-z0-9-]*$/);
  const workspace = `${environment}__${deploymentId}`;
  for (const unit of units) checkUnitOwnership(unit.project, unit.id, bucket, environment, workspace);
  const rootDirectory = path.join(root, 'etherplan/deployment/.etherplan', workspace, 'source');
  let beneficiaryRow: string | undefined, feeRow: string | undefined;
  if (request.forwardingTableId)
    beneficiaryRow = readForwardingTableSeed(environment, String(request.forwardingTableId)).seed.beneficiaryRow;
  if (request.nameCoreId) {
    const feeToken = readNameCoreSeed(environment, String(request.nameCoreId)).seed.feeTokenAddress;
    feeRow = Object.keys(bridgeIds).find(key =>
      same(readSeedDocument(environment, String(bridgeIds[key]), factoryId).deployment.underlyingAddress, feeToken),
    );
  }
  await connectRootUnits(units, environment, bridgeIds as Record<string, string>, beneficiaryRow, feeRow);
  await writeRootProject(rootDirectory, chain.chainId, units);
  save(path.join(directory, 'root.json'), { projectDirectory: rootDirectory, workspace, lockedTokens: gates });
  console.log(path.join(directory, 'root.json'));
}

function operationCodeHash(): string {
  const artifact = json(path.join(root, 'dist/l1_contracts/artifacts/OperationExecutor.sol/OperationExecutor.json'));
  const runtime = stringField(
    record(artifact.deployedBytecode, 'deployedBytecode').object,
    'OperationExecutor runtime',
  );
  return stringField(
    keccak256((runtime.startsWith('0x') ? runtime : `0x${runtime}`) as `0x${string}`),
    'OperationExecutor runtime hash',
    bytes32,
  );
}
