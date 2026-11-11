import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';

import { root, run } from '../lib/commands.js';
import {
  type BridgeWithdrawalExecutorInputs,
  type BridgeWithdrawalExecutorPins,
  type WithdrawalExecutorInputs,
  type WithdrawalExecutorName,
  type WithdrawalExecutorPins,
  computeBridgeWithdrawalExecutorPins,
  computeWithdrawalExecutorPins,
  create2Factory,
  fpcFunderAddress,
  requireBridgePlanMatchesPins,
  resolveWithdrawalExecutorInputs,
  withdrawalExecutorInitcode,
  withdrawalExecutorNames,
} from '../bridge/withdrawal_executor_pins.js';

const artifacts = [
  'PlainWithdrawalExecutor',
  'StablecoinWithdrawalExecutor',
  'PlainWithdrawalSubsidy',
  'StablecoinWithdrawalSubsidy',
  'FPCFunderTestnet',
].map(name =>
  path.join(root, `dist/l1_contracts/artifacts/${name}.sol/${name}.json`),
);
const built = () => artifacts.every(file => existsSync(file));
// Anvil's first well-known development account; it signs only on the throwaway local chain.
const anvilKey = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const owner = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const a = (digit: string) => `0x${digit.repeat(40)}`;

test('computed withdrawal executor pins reproduce the local overlay pins', t => {
  if (!built()) {
    t.skip('needs the bridge L1 build');
    return;
  }
  const overlay = readFileSync(path.join(root, 'etherplan/bridge/main.local.ethpvars'), 'utf8');
  const value = (name: string) => new RegExp(`^${name} = "(0x[0-9a-f]+)"$`, 'm').exec(overlay)![1]!;
  const prepared: BridgeWithdrawalExecutorInputs = {
    mixer: /^mixer = "(.+)"$/m.exec(overlay)![1]!,
    portal: value('portal'),
    owner: value('owner'),
    priceFeed: value('withdrawalPriceFeedAddress'),
    asset: value('underlyingAddress'),
    assetDecimals: 18,
    fee: /^plainWithdrawalExecutorFee = "([0-9]+)"$/m.exec(overlay)![1]!,
  };
  const fpcFunder = fpcFunderAddress(prepared, {
    chainId: Number(/^chainId = ([0-9]+)$/m.exec(overlay)![1]!),
    registry: value('registryAddress'),
    rollupVersion: /^rollupVersion = "([0-9]+)"$/m.exec(overlay)![1]!,
    l2Beneficiary: value('fpcBeneficiary'),
  });
  const inputs = resolveWithdrawalExecutorInputs(prepared, fpcFunder);
  const pins = computeBridgeWithdrawalExecutorPins(inputs);
  assert.equal(pins.plainWithdrawalExecutor.executorCodeHash, value('withdrawalExecutorCodeHash'));
  assert.equal(pins.plainWithdrawalExecutor.subsidyCodeHash, value('withdrawalSubsidyCodeHash'));
  assert.equal(pins.stablecoinWithdrawalExecutor.executorCodeHash, value('stablecoinWithdrawalExecutorCodeHash'));
  assert.equal(pins.stablecoinWithdrawalExecutor.subsidyCodeHash, value('stablecoinWithdrawalSubsidyCodeHash'));
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

// Runtime code that returns `word` for every call: PUSH32 word, MSTORE at 0, RETURN 32 bytes.
const returns = (word: string | number) =>
  `0x7f${(typeof word === 'number' ? word.toString(16) : word.slice(2)).padStart(64, '0')}60005260206000f3`;

async function deployOnAnvil(
  inputs: WithdrawalExecutorInputs,
  name: WithdrawalExecutorName,
  stubs: Record<string, string>,
): Promise<{ executorCodeHash: string; subsidy: string; subsidyCodeHash: string }> {
  const port = await freePort();
  const rpc = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore' });
  const cast = (args: string[]) => run('cast', [...args, '--rpc-url', rpc]).stdout.trim();
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100 && !ready; attempt++) {
      ready = run('cast', ['chain-id', '--rpc-url', rpc], { allowFailure: true }).status === 0;
      if (!ready) await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, 'local Anvil chain did not start');
    for (const [target, code] of Object.entries(stubs)) cast(['rpc', 'anvil_setCode', target, code]);
    const pins = computeWithdrawalExecutorPins(inputs, name);
    const initcode = withdrawalExecutorInitcode(inputs, name);
    cast(['send', create2Factory, pins.salt + initcode.slice(2), '--private-key', anvilKey]);
    const subsidy = cast(['call', pins.executor, 'SUBSIDY()(address)']);
    return {
      executorCodeHash: cast(['codehash', pins.executor]),
      subsidy,
      subsidyCodeHash: cast(['codehash', subsidy]),
    };
  } finally {
    anvil.kill();
  }
}

const anvilMissing = () => Boolean(spawnSync('anvil', ['--version']).error);

test('computed pins of each withdrawal executor match a local deployment', async t => {
  if (!built() || anvilMissing()) {
    t.skip('needs the bridge L1 build and Anvil');
    return;
  }
  const inputs: WithdrawalExecutorInputs = {
    mixer: 'oxide/test/brg-pins',
    portal: a('6'),
    owner,
    priceFeed: a('8'),
    asset: a('1'),
    assetDecimals: 6,
    fee: '100000',
    beneficiary: a('9'),
  };
  // The Portal returns its underlying, the token returns its decimals, and the feed returns its 8 decimals.
  const stubs = {
    [inputs.portal]: returns(inputs.asset),
    [inputs.asset]: returns(6),
    [inputs.priceFeed]: returns(8),
  };
  for (const name of withdrawalExecutorNames) {
    const deployed = await deployOnAnvil(inputs, name, stubs);
    const pins = computeWithdrawalExecutorPins(inputs, name);
    assert.equal(deployed.executorCodeHash, pins.executorCodeHash, name);
    assert.equal(deployed.subsidy.toLowerCase(), pins.subsidy.toLowerCase(), name);
    assert.equal(deployed.subsidyCodeHash, pins.subsidyCodeHash, name);
  }
});

const executorPins = (digit: number): WithdrawalExecutorPins => ({
  salt: `0x${'1'.repeat(64)}`,
  initcodeHash: `0x${String(digit).repeat(64)}`,
  executor: a(String(digit + 1)),
  executorCodeHash: `0x${String(digit + 2).repeat(64)}`,
  subsidy: a(String(digit + 3)),
  subsidyCodeHash: `0x${String(digit + 4).repeat(64)}`,
});
const pins: BridgeWithdrawalExecutorPins = {
  plainWithdrawalExecutor: executorPins(2),
  stablecoinWithdrawalExecutor: executorPins(4),
};
const resource = (name: WithdrawalExecutorName) => ({
  id: `contract:${name}`,
  action: 'deploy',
  address: pins[name].executor,
  salt: pins[name].salt,
  initcodeHash: pins[name].initcodeHash,
  expectedCodeHash: pins[name].executorCodeHash,
  creationProofMode: 'pinned-runtime',
  createdCode: [
    { getter: 'SUBSIDY', createNonce: 1, address: pins[name].subsidy, codeHash: pins[name].subsidyCodeHash },
  ],
});
const plan = (changed: Partial<Record<WithdrawalExecutorName, object>> = {}) => ({
  resources: [
    { id: 'external:oxidePortal' },
    ...withdrawalExecutorNames.map(name => ({ ...resource(name), ...changed[name] })),
  ],
});

test('bridge plan must deploy each withdrawal executor with its computed pins', () => {
  requireBridgePlanMatchesPins(plan(), pins);
  for (const name of withdrawalExecutorNames) {
    requireBridgePlanMatchesPins(plan({ [name]: { action: 'reuse', createdCode: [] } }), pins);
    for (const changed of [
      { expectedCodeHash: `0x${'9'.repeat(64)}` },
      { createdCode: [] },
      { createdCode: [{ ...resource(name).createdCode[0], codeHash: `0x${'9'.repeat(64)}` }] },
      { creationProofMode: 'replay' },
    ])
      assert.throws(
        () => requireBridgePlanMatchesPins(plan({ [name]: changed }), pins),
        new RegExp(`differs from the computed ${name} pins`),
      );
    assert.throws(
      () => requireBridgePlanMatchesPins(plan({ [name]: { address: a('9') } }), pins),
      new RegExp(`places ${name} elsewhere`),
    );
    assert.throws(
      () =>
        requireBridgePlanMatchesPins(
          { resources: plan().resources.filter(value => value.id !== `contract:${name}`) },
          pins,
        ),
      new RegExp(`omits contract:${name}`),
    );
  }
});

const base: WithdrawalExecutorInputs = {
  mixer: 'oxide/test/brg-pins',
  portal: a('6'),
  owner,
  priceFeed: a('8'),
  asset: a('1'),
  assetDecimals: 6,
  fee: '0',
  beneficiary: a('9'),
};

test('withdrawal executor inputs reject a non-decimal fee', () => {
  assert.throws(() => computeBridgeWithdrawalExecutorPins({ ...base, fee: '0x10' }), /invalid withdrawal fee/);
});
