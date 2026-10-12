import { UPDATES_VALUE_SIZE } from '@aztec-labs/constants';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { ContractInstanceWithAddress } from '@aztec-labs/stdlib/contract';
import {
  DelayedPublicMutableValues,
  DelayedPublicMutableValuesWithHash,
  ScheduledDelayChange,
  ScheduledValueChange,
} from '@aztec-labs/stdlib/delayed-public-mutable';

import { predictOxideTokenInstance } from '@oxide/oxide-client/token.js';
import { TOKEN_UPDATE_DELAY } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { describe, expect, it } from '@jest/globals';

import { addL2TokenObservations } from './l2_resources.js';
import { type L2Inputs, type L2Node, l2TokenResourceId, predictL2Tuple, tokenImmutables } from './l2_tuple.js';
import type { ResolvedLabel } from './resolve.js';
import { Resources } from './resources.js';

const inputs: L2Inputs = {
  deploymentEnv: 'staging',
  version: 'v10',
  chainId: '31337',
  registry: '0x1111111111111111111111111111111111111111',
  rollupVersion: '1',
  portal: '0x2222222222222222222222222222222222222222',
  teeRegistry: '0x3333333333333333333333333333333333333333',
  name: 'Test token',
  symbol: 'TEST',
  decimals: 18,
  maxNoteAmount: String(2583n * 10n ** 18n),
};
const NETWORK_ID = 'external/node/v10';

describe('the L2 token observation', () => {
  it('waits while the token is not published', async () => {
    const { observe } = await observation();
    const result = await observe();
    expect(result.state).toEqual({ published: false, locked: false });
    expect(result.complete).toBe(false);
  });

  it('is complete once the token is published and locked', async () => {
    const { observe, publishAndLock } = await observation();
    await publishAndLock();
    const result = await observe();
    expect(result.state).toEqual({ published: true, locked: true });
    expect(result.complete).toBe(true);
  });

  it('declares the id the portal waits for, after the node', async () => {
    const { declaration } = await observation();
    expect(declaration.id).toBe(l2TokenResourceId('v10', 'dai'));
    expect(declaration.operation).toBe('read');
    expect(declaration.dependencies).toEqual([NETWORK_ID]);
  });
});

async function observation() {
  const l2 = await predictL2Tuple(inputs);
  const token = await predictOxideTokenInstance(tokenImmutables(inputs));
  const live = new Map<string, ContractInstanceWithAddress>();
  const storage = new Map<string, Fr>();
  const node: L2Node = {
    getContract: address => Promise.resolve(live.get(address.toString())),
    getPublicStorageAt: (_block, _address, slot) => Promise.resolve(storage.get(slot.toString()) ?? Fr.ZERO),
  };
  const label = { node, version: 'v10', tokens: [{ name: 'dai', l2 }] } as unknown as ResolvedLabel;
  const resources = new Resources();
  const [id] = addL2TokenObservations(resources, label, NETWORK_ID);
  const resource = resources.byId.get(id)!;
  const publishAndLock = async () => {
    live.set(token.address.toString(), token);
    const { delayedPublicMutableSlot } = await DelayedPublicMutableValuesWithHash.getContractUpdateSlots(token.address);
    const values = new DelayedPublicMutableValues(
      ScheduledValueChange.empty(UPDATES_VALUE_SIZE),
      new ScheduledDelayChange(undefined, BigInt(TOKEN_UPDATE_DELAY), 0n),
    );
    await values.writeToTree(delayedPublicMutableSlot, (slot, value) => {
      storage.set(slot.toString(), value);
      return Promise.resolve();
    });
  };
  return { declaration: resource.declaration, observe: () => Promise.resolve(resource.observe()), publishAndLock };
}
