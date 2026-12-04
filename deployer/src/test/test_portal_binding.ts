import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { type AbiEvent, type Hex, encodeAbiParameters, encodeEventTopics, parseAbiItem } from 'viem';

import type { BridgeSeed } from '../bridge/parse_bridge_seed.js';
import {
  type PortalTerms,
  noDepositAuth,
  portalParameters,
  predictPortal,
  requirePortalCreation,
} from '../bridge/portal_binding.js';
import { root } from '../lib/commands.js';

const hex = (digit: string, bytes: number) => `0x${digit.repeat(bytes * 2)}`;
const portalFactory = hex('a', 20);
const portal = hex('b', 20);
const underlying = hex('c', 20);
const l2Token = hex('d', 32);
const codeHash = hex('3', 32);
const terms: PortalTerms = {
  portalFactory,
  underlying,
  txAmountCap: '5',
  rate: '6',
  globalLimit: '7',
  depositAuth: hex('e', 32),
};
// One change of each term of a Portal.
const changes: Partial<PortalTerms>[] = [
  { underlying: hex('9', 20) },
  { txAmountCap: '9' },
  { rate: '9' },
  { globalLimit: '9' },
  { depositAuth: hex('f', 32) },
];

// The PortalDeployed event of the PortalFactory, as its Solidity source declares it.
const portalDeployed = parseAbiItem(
  'event PortalDeployed(address indexed portal, address indexed underlying, bytes32 l2Token, ' +
    '(uint128 txAmountCap, uint256 rate, uint256 globalLimit) caps, bytes32 depositAuth)',
) as AbiEvent;

// The receipt of a deployPortal call in which the factory emitted PortalDeployed for `terms`.
function receipt(emitted: PortalTerms) {
  return {
    status: '0x1',
    blockNumber: '0x10',
    transactionHash: hex('1', 32),
    blockHash: hex('2', 32),
    logs: [
      {
        address: portalFactory,
        topics: encodeEventTopics({
          abi: [portalDeployed],
          args: { portal: portal as Hex, underlying: emitted.underlying as Hex },
        }),
        data: encodeAbiParameters(portalDeployed.inputs.filter(input => !input.indexed), [
          l2Token as Hex,
          {
            txAmountCap: BigInt(emitted.txAmountCap),
            rate: BigInt(emitted.rate),
            globalLimit: BigInt(emitted.globalLimit),
          },
          emitted.depositAuth as Hex,
        ]),
      },
    ],
  };
}

test('the PortalDeployed event proves each term of the Portal and its L2 token', () => {
  const created = receipt(terms);
  assert.equal(requirePortalCreation(created, { ...terms, portal, l2Token }, codeHash).blockNumber, '16');
  for (const change of [...changes, { l2Token: hex('f', 32) }])
    assert.throws(
      () => requirePortalCreation(created, { ...terms, portal, l2Token, ...change }, codeHash),
      /PortalDeployed event has another underlying, token or parameter/,
      JSON.stringify(change),
    );
});

test(
  'each term of a Portal gives another Portal address',
  {
    skip: existsSync(path.join(root, 'dist/l1_contracts/artifacts/OxidePortal.sol/OxidePortal.json'))
      ? false
      : 'needs dist/l1_contracts',
  },
  () => {
    const factory = {
      teeRegistry: hex('1', 20),
      registryAddress: hex('2', 20),
      rollupVersion: '1',
      frozenNotesVerifier: hex('4', 20),
      frozenDepositsVerifier: hex('5', 20),
      unprocessedDepositVerifier: hex('6', 20),
    };
    const expected = predictPortal(factory, terms).portal;
    for (const change of changes)
      assert.notEqual(predictPortal(factory, { ...terms, ...change }).portal, expected, JSON.stringify(change));
  },
);

test('a Portal names the DepositAuth of its bridge factory unless its seed sets "none"', () => {
  const factoryDepositAuth = hex('e', 32);
  const seed = { txAmountCap: '5', rate: '6', globalLimit: '7' } as BridgeSeed;
  for (const [depositAuth, factory, expected] of [
    [undefined, factoryDepositAuth, factoryDepositAuth],
    ['none', factoryDepositAuth, noDepositAuth],
    [undefined, undefined, noDepositAuth],
    ['none', undefined, noDepositAuth],
  ] as const)
    assert.equal(
      portalParameters({ ...seed, ...(depositAuth ? { depositAuth } : {}) }, factory).depositAuth,
      expected,
      `${depositAuth} ${factory}`,
    );
});
