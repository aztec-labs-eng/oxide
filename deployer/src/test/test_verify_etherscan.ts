import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  type Artifact,
  type Etherscan,
  deploymentTargets,
  etherscanClient,
  matchCreationCode,
  planVerification,
  readArtifacts,
} from '../operations/verify_etherscan.js';

const a = (digit: string) => `0x${digit.repeat(40)}`;
const placeholder = `__$${'0'.repeat(34)}$__`;

const plain: Artifact = { contract: 'src/A.sol:A', code: 'aabbcc', links: [] };
const linked: Artifact = {
  contract: 'src/V.sol:Verifier',
  code: `11${'0'.repeat(40)}22`,
  links: [{ start: 2, length: 40, library: 'src/V.sol:Lib' }],
};

test('deployment targets collect each nonzero address once with every path', () => {
  const targets = deploymentTargets({
    teeRegistry: a('1'),
    paymaster: a('0'),
    label: 'v6.0.0',
    bridges: [{ portal: a('2'), l2TokenImmutables: { teeRegistry: a('1').toUpperCase().replace('0X', '0x') } }],
  });
  assert.deepEqual(targets, [
    { address: a('1'), paths: ['teeRegistry', 'bridges[0].l2TokenImmutables.teeRegistry'] },
    { address: a('2'), paths: ['bridges[0].portal'] },
  ]);
});

test('creation code match gives constructor arguments and linked libraries', () => {
  assert.deepEqual(matchCreationCode('0xAABBCC0001', [plain, linked]), [
    { contract: 'src/A.sol:A', constructorArgs: '0x0001', libraries: {} },
  ]);
  assert.deepEqual(matchCreationCode(`0x11${'ab'.repeat(20)}22`, [plain, linked]), [
    { contract: 'src/V.sol:Verifier', constructorArgs: '0x', libraries: { 'src/V.sol:Lib': `0x${'ab'.repeat(20)}` } },
  ]);
  assert.deepEqual(matchCreationCode('0xaabbcd', [plain, linked]), []);
  assert.deepEqual(matchCreationCode('0xaabb', [plain]), []);
});

test('a library linked twice must have one address', () => {
  const twice: Artifact = {
    contract: 'src/T.sol:T',
    code: `${'0'.repeat(40)}${'0'.repeat(40)}`,
    links: [
      { start: 0, length: 40, library: 'src/T.sol:Lib' },
      { start: 40, length: 40, library: 'src/T.sol:Lib' },
    ],
  };
  assert.equal(matchCreationCode(`0x${'ab'.repeat(20)}${'ab'.repeat(20)}`, [twice]).length, 1);
  assert.equal(matchCreationCode(`0x${'ab'.repeat(20)}${'cd'.repeat(20)}`, [twice]).length, 0);
});

test('artifacts are read with their compilation target and link offsets in hex characters', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'verify-etherscan-'));
  mkdirSync(path.join(directory, 'V.sol'));
  writeFileSync(
    path.join(directory, 'V.sol', 'Verifier.json'),
    JSON.stringify({
      bytecode: {
        object: `0x11${placeholder}22`,
        linkReferences: { 'src/V.sol': { Lib: [{ start: 1, length: 20 }] } },
      },
      metadata: { settings: { compilationTarget: { 'src/V.sol': 'Verifier' } } },
    }),
  );
  writeFileSync(path.join(directory, 'V.sol', 'Interface.json'), JSON.stringify({ bytecode: { object: '0x' } }));
  const artifacts = readArtifacts([directory, directory]);
  assert.deepEqual(artifacts, [
    {
      contract: 'src/V.sol:Verifier',
      code: `11${placeholder}22`.toLowerCase(),
      links: [{ start: 2, length: 40, library: 'src/V.sol:Lib' }],
    },
  ]);
});

test('the plan skips verified and external contracts and adds linked libraries', async () => {
  const library = `0x${'ab'.repeat(20)}`;
  const code: Record<string, string> = {
    [a('1')]: '0xaabbcc00',
    [a('2')]: `0x11${'ab'.repeat(20)}22`,
    [a('3')]: '0xdeadbeef',
    [library]: '0xaabbcc',
  };
  const etherscan: Etherscan = {
    verified: async target => target === a('4'),
    creationCode: async target => code[target],
  };
  const plan = await planVerification(
    [a('1'), a('2'), a('3'), a('4'), a('5')].map(item => ({ address: item, paths: [item] })),
    [plain, linked],
    etherscan,
  );
  assert.deepEqual(
    plan.map(item => [item.address, item.status, 'contract' in item ? item.contract : undefined]),
    [
      [a('1'), 'pending', 'src/A.sol:A'],
      [a('2'), 'pending', 'src/V.sol:Verifier'],
      [a('3'), 'external', undefined],
      [a('4'), 'verified', undefined],
      [a('5'), 'no-code', undefined],
      [library, 'pending', 'src/A.sol:A'],
    ],
  );
  assert.deepEqual(plan.at(-1)!.paths, [`${a('2')} library src/V.sol:Lib`]);
});

test('the Etherscan client retries a rate limit and reads both endpoints', async () => {
  const calls: URL[] = [];
  const responses: unknown[] = [
    { status: '0', message: 'NOTOK', result: 'Max calls per sec rate limit reached (5/sec)' },
    { status: '1', result: [{ SourceCode: '' }] },
    { status: '1', result: [{ creationBytecode: '0xaabb' }] },
    { status: '0', message: 'No data found', result: null },
  ];
  const client = etherscanClient('1', 'key', async url => {
    calls.push(url);
    return responses.shift();
  });
  assert.equal(await client.verified(a('1')), false);
  assert.equal(await client.creationCode(a('1')), '0xaabb');
  assert.equal(await client.creationCode(a('2')), undefined);
  assert.equal(calls[0]!.searchParams.get('chainid'), '1');
  assert.equal(calls[2]!.searchParams.get('action'), 'getcontractcreation');
});

test('a verified contract still adds its unverified linked libraries', async () => {
  const library = `0x${'ab'.repeat(20)}`;
  const etherscan: Etherscan = {
    verified: async target => target === a('2'),
    creationCode: async target => (target === a('2') ? `0x11${'ab'.repeat(20)}22` : '0xaabbcc'),
  };
  const plan = await planVerification([{ address: a('2'), paths: ['verifier'] }], [plain, linked], etherscan);
  assert.deepEqual(
    plan.map(item => [item.address, item.status]),
    [
      [a('2'), 'verified'],
      [library, 'pending'],
    ],
  );
});

test('an Etherscan error other than no data stops the plan', async () => {
  const responses: unknown[] = [{ status: '0', message: 'NOTOK', result: 'Invalid API Key' }];
  const client = etherscanClient('1', 'key', async () => responses.shift());
  await assert.rejects(client.creationCode(a('1')), /getcontractcreation failed for .*Invalid API Key/);
});
