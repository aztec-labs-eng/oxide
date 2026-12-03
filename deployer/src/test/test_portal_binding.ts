import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type AbiEvent, type Hex, encodeAbiParameters, encodeEventTopics } from 'viem';

import {
  type PortalKind,
  type PortalTerms,
  plainPortalKind,
  requirePortalCreation,
  verifiedPortalKind,
} from '../bridge/portal_binding.js';

const hex = (digit: string, bytes: number) => `0x${digit.repeat(bytes * 2)}`;
const portalFactory = hex('a', 20);
const portal = hex('b', 20);
const underlying = hex('c', 20);
const l2Token = hex('d', 32);
const codeHash = hex('3', 32);

// The receipt of a deployPortal call in which the factory emitted PortalDeployed with `values` after the indexed
// Portal and underlying token.
function receipt(kind: PortalKind, values: unknown[]) {
  const event = kind.event[0] as AbiEvent;
  return {
    status: '0x1',
    blockNumber: '0x10',
    transactionHash: hex('1', 32),
    blockHash: hex('2', 32),
    logs: [
      {
        address: portalFactory,
        topics: encodeEventTopics({ abi: [event], args: { portal, underlying } } as never),
        data: encodeAbiParameters(
          event.inputs.filter(input => !input.indexed),
          values,
        ) as Hex,
      },
    ],
  };
}

// For each kind: the terms of a Portal, the values its factory emits for them, and the term changes that the event
// must refuse.
const kinds: {
  kind: PortalKind;
  terms: PortalTerms;
  emitted: unknown[];
  changes: Partial<Record<string, string>>[];
}[] = [
  {
    kind: plainPortalKind,
    terms: { portalFactory, underlying, txAmountCap: '5', rate: '6', globalLimit: '7' },
    emitted: [l2Token, { txAmountCap: 5n, rate: 6n, globalLimit: 7n }],
    changes: [{ txAmountCap: '9' }, { rate: '9' }, { globalLimit: '9' }, { underlying: hex('e', 20) }],
  },
  {
    kind: verifiedPortalKind,
    terms: { portalFactory, underlying, txAmountCap: '5', depositAuth: hex('e', 32) },
    emitted: [l2Token, 5n, hex('e', 32)],
    changes: [{ txAmountCap: '9' }, { depositAuth: hex('f', 32) }, { underlying: hex('e', 20) }],
  },
];

test('the PortalDeployed event of a Portal of either kind proves its terms, and only its own kind', () => {
  for (const { kind, terms, emitted, changes } of kinds) {
    const created = receipt(kind, emitted);
    assert.equal(requirePortalCreation(created, { ...terms, portal, l2Token }, codeHash).blockNumber, '16');
    for (const change of changes)
      assert.throws(
        () => requirePortalCreation(created, { ...terms, ...change, portal, l2Token } as never, codeHash),
        /PortalDeployed event has another underlying, token or caps/,
        `${kind.portalModule} ${JSON.stringify(change)}`,
      );
    assert.throws(
      () => requirePortalCreation(created, { ...terms, portal, l2Token: hex('f', 32) }, codeHash),
      /PortalDeployed event has another underlying, token or caps/,
    );
    // The event of the other kind has another layout, so it proves no Portal of this kind.
    const other = kinds.find(item => item.kind !== kind)!;
    assert.throws(
      () => requirePortalCreation(created, { ...other.terms, portal, l2Token }, codeHash),
      /no single PortalDeployed event for the Portal/,
    );
  }
});
