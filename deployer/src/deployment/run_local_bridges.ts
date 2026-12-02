import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type Abi, type Hex, encodeDeployData } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

import { buildBridgeL1Contracts } from '../bridge/build_bridge_l1_contracts.js';
import { buildL2Token } from '../bridge/build_l2_token.js';
import { buildRefundVerifiers } from '../bridge/build_refund_verifiers.js';
import { publishLockedL2Token } from '../bridge/deploy_l2_token.js';
import type { BridgeSeedDocument } from '../bridge/parse_bridge_seed.js';
import { portalBinding } from '../bridge/portal_binding.js';
import { bridgeVariables } from '../bridge/prepare_bridge_inputs.js';
import { builtTokenArtifactFile, parseTokenImmutables } from '../bridge/token_immutables.js';
import { bridgeFactoryVariables } from '../bridge_factory/prepare_bridge_factory_inputs.js';
import { withLocalAnvil } from '../lib/anvil.js';
import { deploymentAztecNode } from '../lib/aztec_node.js';
import {
  address,
  buildRun,
  bytes32,
  ethpvars,
  liveCodeHash,
  parseJson,
  record,
  requireIgnoredOutput,
  requireValue,
  root,
  run,
  stringField,
  writeJson,
} from '../lib/commands.js';
import { registryL2 } from '../lib/l2.js';
import { pcr0Hash } from '../lib/release_schema.js';
import { anvilKey, measureRootPins, predictBridgeFactory } from './prepare_root_bindings.js';
import { rootResources } from './prepare_root_inputs.js';

const environment = 'local';
const factoryId = 'bfc-local';
const zeroHash = `0x${'00'.repeat(32)}`;
// The caps of the v6-prod DAI bridge, for an underlying token with 18 decimals.
const caps = {
  txAmountCap: '5166000000000000000000',
  rate: '1157407407407407407',
  globalLimit: '100000000000000000000000',
};
const mocks = [
  'test/fixtures/MockCertManager.sol',
  'test/fixtures/MockNitroValidator.sol',
  'test/mocks/MintableToken.sol',
];
// What a run reads from dist/l1_contracts/artifacts: the contracts of the root, the refund verifiers, and the mocks.
const l1Artifacts = [
  ...[
    'OxidePortal',
    'PortalFactory',
    'TeeRegistry',
    'CertManager',
    'NitroValidator',
    'FirstProverProofSubmitter',
    'ProverSubsidy',
    'MockCertManager',
    'MockNitroValidator',
    'MintableToken',
  ].map(name => `${name}.sol/${name}.json`),
  ...['FrozenNotesRefundVerifier', 'FrozenDepositsRefundVerifier', 'UnprocessedDepositRefundVerifier'].map(
    name => `${name}.sol/HonkVerifier.json`,
  ),
];

// The inputs that a --prebuilt run reads and does not build, which are missing under `base`: the L1 artifacts and
// the compiled L2 token (builtTokenArtifactFile).
export function missingPrebuiltArtifacts(base = root): string[] {
  return [
    ...l1Artifacts.map(file => path.join(base, 'dist/l1_contracts/artifacts', file)),
    builtTokenArtifactFile(),
  ].filter(file => !existsSync(file));
}

function deploy(rpc: string, name: string, args: unknown[]): string {
  const file = path.join(root, 'dist/l1_contracts/artifacts', `${name}.sol`, `${name}.json`);
  const artifact = record(parseJson(readFileSync(file), file), file);
  const data = encodeDeployData({
    abi: artifact.abi as Abi,
    bytecode: stringField(record(artifact.bytecode, `${name} bytecode`).object, `${name} init code`) as Hex,
    args,
  });
  const receipt = record(
    parseJson(
      run('cast', ['send', '--private-key', anvilKey, '--rpc-url', rpc, '--json', '--create', data]).stdout,
      `${name} receipt`,
    ),
    `${name} receipt`,
  );
  return stringField(receipt.contractAddress, `${name} address`, address);
}

// run_local_bridges [--prebuilt] OUTPUT_DIR KEY...: deploys the Etherplan root on the L1 of a local Aztec network, with
// one bridge for each key. A mock CertManager and a mock NitroValidator take the place of the TEE attestation contracts, and a
// MintableToken with 18 decimals, named `Local <KEY>`, is the underlying token of each bridge, whose L2 token takes its
// name, symbol and decimals. The first Anvil account deploys the contracts and is the Portal owner. ETH_RPC_URL and
// AZTEC_NODE_URL default to the ports of
// `aztec start --local-network`. LOCAL_PCR0 sets the PCR0 that the TeeRegistry accepts; the default is the PCR0 of the
// end-to-end tests. Each run deploys a new set of contracts. It writes local-bridges.json, with the addresses, to
// OUTPUT_DIR. It builds the refund verifiers, the L1 contracts, the mocks and the L2 token first. With --prebuilt it
// builds nothing and reads them where a build left them (missingPrebuiltArtifacts), so a checkout with pinned
// artifacts runs it without a Noir compile.
export async function runLocalBridges(args: string[]): Promise<void> {
  const prebuilt = args[0] === '--prebuilt';
  const [directory, ...keys] = prebuilt ? args.slice(1) : args;
  requireValue(
    directory &&
      keys.length > 0 &&
      keys.every(key => /^[a-z0-9]{1,12}$/.test(key)) &&
      new Set(keys).size === keys.length,
    'usage: run_local_bridges [--prebuilt] OUTPUT_DIR KEY...',
  );
  const out = requireIgnoredOutput(directory, 'local bridges directory');
  mkdirSync(out, { recursive: true });
  const rpc = (process.env.ETH_RPC_URL ||= 'http://127.0.0.1:8545');
  const nodeUrl = (process.env.AZTEC_NODE_URL ||= 'http://127.0.0.1:8080');
  process.env.AZTEC_LOCAL = 'true';
  process.env.AZTEC_DEPLOYER_SECRET ||= `0x00${randomBytes(31).toString('hex')}`;
  const info = await deploymentAztecNode(nodeUrl).getNodeInfo();
  requireValue(!info.realProofs, 'run_local_bridges needs a local Aztec network without real proofs');
  requireValue(
    run('cast', ['chain-id', '--rpc-url', rpc]).stdout.trim() === String(info.l1ChainId),
    'ETH_RPC_URL is not the L1 of the Aztec node',
  );

  if (prebuilt) {
    const missing = missingPrebuiltArtifacts();
    requireValue(missing.length === 0, `--prebuilt needs ${missing.join(', ')}`);
  } else {
    buildRefundVerifiers([]);
    buildBridgeL1Contracts(['--refund-verifiers']);
    buildRun('aztec-forge', ['build', ...mocks], path.join(root, 'l1-contracts'));
    buildL2Token([]);
  }

  const owner = privateKeyToAddress(anvilKey);
  const pin = (at: string) => ({ address: at, codeHash: liveCodeHash(at, rpc) });
  const certManager = deploy(rpc, 'MockCertManager', []);
  const nitroValidator = deploy(rpc, 'MockNitroValidator', []);
  run('cast', [
    'send',
    nitroValidator,
    'setCertManager(address)',
    certManager,
    '--private-key',
    anvilKey,
    '--rpc-url',
    rpc,
  ]);
  const pcr0 = (process.env.LOCAL_PCR0 ?? createHash('sha384').update('oxide-test-pcr0').digest('hex')).replace(
    /^0x/,
    '',
  );
  const registryAddress = info.l1ContractAddresses.registryAddress.toString();
  const rollupVersion = String(info.rollupVersion);
  const common = bridgeFactoryVariables({
    environment,
    id: factoryId,
    seed: { rollupVersion, teeAttestation: { certManager: pin(certManager), nitroValidator: pin(nitroValidator) } },
    chain: {
      chainId: info.l1ChainId,
      genesisHash: run('cast', ['block', '0', '--field', 'hash', '--rpc-url', rpc]).stdout.trim(),
      registryAddress,
      registryCodeHash: liveCodeHash(registryAddress, rpc),
    },
    l2: registryL2(registryAddress, rollupVersion, rpc),
    owner,
    pcr0Hash: pcr0Hash(pcr0),
  });

  const vars = path.join(out, 'root.ethpvars');
  const bridges: Record<string, ReturnType<typeof bridgeVariables>> = {};
  const temporary = mkdtempSync(path.join(out, '.root-'));
  try {
    const { addresses } = await predictBridgeFactory(common, temporary);
    for (const key of keys) {
      const symbol = key.toUpperCase();
      const name = `Local ${symbol}`;
      const underlying = deploy(rpc, 'MintableToken', [name, symbol, 18]);
      const document: BridgeSeedDocument = {
        deployment: {
          underlyingAddress: underlying,
          underlyingCodeHash: liveCodeHash(underlying, rpc),
          bridgeFactory: factoryId,
          rollupVersion,
          ...caps,
        },
        policies: { pricing: { subsidyPerProverClaim: '0' } },
        // The L2 token takes the underlying's name, symbol and decimals: a wallet reads them off the Portal to find it
        // (oxide-client's readOxideTokenImmutables).
        token: { name, symbol, decimals: 18 },
      };
      const { portal } = portalBinding(addresses, { underlyingAddress: underlying, ...caps });
      const token = await publishLockedL2Token({
        immutables: parseTokenImmutables({
          portal,
          teeRegistry: addresses.teeRegistry,
          ...document.token,
          maxNoteAmount: caps.txAmountCap,
        }),
        expectedChainId: String(info.l1ChainId),
        expectedRollup: common.rollup,
      });
      bridges[key] = bridgeVariables(environment, `brg-${key}-local`, document, {
        portal,
        portalCodeHash: zeroHash,
        l2Token: stringField(token.address, `${key} L2 token`, bytes32),
      });
    }
    const unpinned = path.join(temporary, 'unpinned.ethpvars');
    writeFileSync(unpinned, ethpvars({ ...common, bridges }), { mode: 0o600 });
    const { spec, resources } = await rootResources(unpinned);
    const pins = await withLocalAnvil(rpc, fork => measureRootPins(spec, resources, owner, fork));
    for (const [key, { portalCodeHash }] of Object.entries(pins.bridges)) bridges[key]!.portalCodeHash = portalCodeHash;
    writeFileSync(vars, ethpvars({ ...common, bridges }), { mode: 0o600 });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }

  // The local workspace has no backend, and its state belongs to the contracts of one run.
  rmSync(path.join(root, 'etherplan/deployment/.etherplan', environment), { recursive: true, force: true });
  delete process.env.ETHERPLAN_REQUIRE_BACKEND;
  Object.assign(process.env, {
    TARGET_ENVIRONMENT: environment,
    ETHERPLAN_DEPLOYERS: owner,
    ETHERPLAN_MAX_SPEND_WEI: (10n ** 21n).toString(),
    ETHERPLAN_NAMED_SIGNERS: JSON.stringify({ portalOwner: owner }),
    DEPLOYER_PRIVATE_KEY: anvilKey,
    NAMED_SIGNER_PRIVATE_KEYS: JSON.stringify({ portalOwner: anvilKey }),
  });
  run(
    'bash',
    [
      'deployer/bash/etherplan/run_etherplan.sh',
      'all',
      'etherplan/deployment',
      environment,
      '--pipeline',
      '--var-file',
      vars,
    ],
    { inherit: true },
  );

  const { spec, resources } = await rootResources(vars);
  const contracts = (module: string, key?: string) => {
    const instance = spec.modules!.instances.find(
      item => item.path[0] === module && (key === undefined || (item.path[1] as { key: string }).key === key),
    )!;
    return Object.fromEntries(
      Object.entries(instance.resources.contract ?? {}).map(([name, id]) => [
        name,
        resources.find(item => item.id === id)!.address,
      ]),
    );
  };
  const file = path.join(out, 'local-bridges.json');
  writeJson(file, {
    chainId: info.l1ChainId,
    rollupVersion,
    owner,
    pcr0,
    certManager,
    nitroValidator,
    bridgeFactory: contracts('bridgeFactory'),
    bridges: Object.fromEntries(
      Object.entries(bridges).map(([key, bridge]) => [
        key,
        {
          underlying: bridge.underlyingAddress,
          portal: bridge.portal,
          l2Token: bridge.l2Token,
          ...contracts('bridge', key),
        },
      ]),
    ),
  });
  console.log(JSON.stringify({ localBridgesFile: file }));
}
