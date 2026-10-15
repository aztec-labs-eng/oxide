import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';

import { root, run } from '../lib/commands.js';
import {
  type BridgeWithdrawalExecutorInputs,
  type WithdrawalExecutorInputs,
  type WithdrawalExecutorPins,
  computeWithdrawalExecutorPins,
  create2Factory,
  fpcFunderAddress,
  requireBridgePlanMatchesPins,
  resolveWithdrawalExecutorInputs,
  withdrawalExecutorInitcode,
} from '../bridge/withdrawal_executor_pins.js';

const artifacts = [
  'PlainWithdrawalExecutor',
  'SkyWithdrawalExecutor',
  'PlainWithdrawalSubsidy',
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
    kind: 'plain',
    mixer: /^mixer = "(.+)"$/m.exec(overlay)![1]!,
    portal: value('portal'),
    owner: value('owner'),
    priceFeed: value('withdrawalPriceFeedAddress'),
    asset: value('underlyingAddress'),
    assetDecimals: 18,
    plain: { fee: /^plainWithdrawalExecutorFee = "([0-9]+)"$/m.exec(overlay)![1]! },
    sky: null,
  };
  const fpcFunder = fpcFunderAddress(prepared, {
    chainId: Number(/^chainId = ([0-9]+)$/m.exec(overlay)![1]!),
    registry: value('registryAddress'),
    rollupVersion: /^rollupVersion = "([0-9]+)"$/m.exec(overlay)![1]!,
    l2Beneficiary: value('fpcBeneficiary'),
  });
  const inputs = resolveWithdrawalExecutorInputs(prepared, fpcFunder);
  const pins = computeWithdrawalExecutorPins(inputs);
  assert.equal(pins.executorCodeHash, value('withdrawalExecutorCodeHash'));
  assert.equal(pins.subsidyCodeHash, value('withdrawalSubsidyCodeHash'));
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
    const pins = computeWithdrawalExecutorPins(inputs);
    const initcode = withdrawalExecutorInitcode(inputs);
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

test('computed plain executor pins match a local deployment', async t => {
  if (!built() || anvilMissing()) {
    t.skip('needs the bridge L1 build and Anvil');
    return;
  }
  const inputs: WithdrawalExecutorInputs = {
    kind: 'plain',
    mixer: 'oxide/test/brg-pins',
    portal: a('6'),
    owner,
    priceFeed: a('8'),
    asset: a('1'),
    assetDecimals: 6,
    plain: { fee: '100000', beneficiary: a('9') },
    sky: null,
  };
  // The Portal returns its underlying, the token returns its decimals, and the feed only needs code.
  const deployed = await deployOnAnvil(inputs, {
    [inputs.portal]: returns(inputs.asset),
    [inputs.asset]: returns(6),
    [inputs.priceFeed]: returns(0),
  });
  const pins = computeWithdrawalExecutorPins(inputs);
  assert.equal(deployed.executorCodeHash, pins.executorCodeHash);
  assert.equal(deployed.subsidy.toLowerCase(), pins.subsidy.toLowerCase());
  assert.equal(deployed.subsidyCodeHash, pins.subsidyCodeHash);
});

test('computed Sky executor pins match a local deployment', async t => {
  if (!built() || anvilMissing()) {
    t.skip('needs the bridge L1 build and Anvil');
    return;
  }
  const sky = { dai: a('1'), usds: a('2'), sUsds: a('3'), daiUsds: a('4') };
  const inputs: WithdrawalExecutorInputs = {
    kind: 'sky',
    mixer: 'oxide/test/brg-sky-pins',
    portal: a('6'),
    owner,
    priceFeed: a('8'),
    asset: sky.dai,
    assetDecimals: 18,
    plain: null,
    sky,
  };
  // The Portal holds sUSDS, DAI returns its decimals, and USDS accepts the approval.
  const deployed = await deployOnAnvil(inputs, {
    [inputs.portal]: returns(sky.sUsds),
    [sky.dai]: returns(18),
    [sky.usds]: returns(1),
    [sky.sUsds]: returns(0),
    [sky.daiUsds]: returns(0),
    [inputs.priceFeed]: returns(0),
  });
  const pins = computeWithdrawalExecutorPins(inputs);
  assert.equal(deployed.executorCodeHash, pins.executorCodeHash);
  assert.equal(deployed.subsidy.toLowerCase(), pins.subsidy.toLowerCase());
  assert.equal(deployed.subsidyCodeHash, pins.subsidyCodeHash);
});

const pins: WithdrawalExecutorPins = {
  kind: 'plain',
  salt: `0x${'1'.repeat(64)}`,
  initcodeHash: `0x${'2'.repeat(64)}`,
  executor: a('3'),
  executorCodeHash: `0x${'5'.repeat(64)}`,
  subsidy: a('4'),
  subsidyCodeHash: `0x${'6'.repeat(64)}`,
};
const resource = {
  id: 'contract:plainWithdrawalExecutor',
  action: 'deploy',
  address: pins.executor,
  salt: pins.salt,
  initcodeHash: pins.initcodeHash,
  expectedCodeHash: pins.executorCodeHash,
  creationProofMode: 'pinned-runtime',
  createdCode: [{ getter: 'SUBSIDY', createNonce: 1, address: pins.subsidy, codeHash: pins.subsidyCodeHash }],
};
const plan = (value: object) => ({ resources: [{ id: 'external:oxidePortal' }, value] });

test('bridge plan must deploy the withdrawal executor with the computed pins', () => {
  requireBridgePlanMatchesPins(plan(resource), pins);
  requireBridgePlanMatchesPins(plan({ id: resource.id, action: 'reuse', address: pins.executor }), pins);
  for (const changed of [
    { expectedCodeHash: `0x${'7'.repeat(64)}` },
    { createdCode: [] },
    { createdCode: [{ ...resource.createdCode[0], codeHash: `0x${'7'.repeat(64)}` }] },
    { creationProofMode: 'replay' },
  ])
    assert.throws(
      () => requireBridgePlanMatchesPins(plan({ ...resource, ...changed }), pins),
      /differs from the computed withdrawal executor pins/,
    );
  assert.throws(
    () => requireBridgePlanMatchesPins(plan({ ...resource, address: a('8') }), pins),
    /places the withdrawal executor elsewhere/,
  );
});

const base = { mixer: 'oxide/test/brg-pins', portal: a('6'), owner, priceFeed: a('8'), asset: a('1'), assetDecimals: 6 };
const plain = { fee: '0', beneficiary: a('9') };

test('withdrawal executor inputs reject a fee on a Sky executor', () => {
  const sky = { dai: a('1'), usds: a('2'), sUsds: a('3'), daiUsds: a('4') };
  const inputs = { ...base, kind: 'sky', plain, sky } as unknown as WithdrawalExecutorInputs;
  assert.throws(() => computeWithdrawalExecutorPins(inputs), /only a plain executor has a fee/);
});

test('withdrawal executor inputs reject a plain executor without a fee', () => {
  const inputs = { ...base, kind: 'plain', plain: null, sky: null } as unknown as WithdrawalExecutorInputs;
  assert.throws(() => computeWithdrawalExecutorPins(inputs), /only a plain executor has a fee/);
});

test('withdrawal executor inputs reject a non-decimal fee', () => {
  assert.throws(
    () => computeWithdrawalExecutorPins({ ...base, kind: 'plain', plain: { ...plain, fee: '0x10' }, sky: null }),
    /invalid withdrawal fee/,
  );
});
