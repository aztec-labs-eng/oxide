import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { siloNullifier } from '@aztec/stdlib/hash';
import { computeFeeJuiceMessageNullifier } from '@aztec/stdlib/messaging';

import { beforeEach, expect, jest, test } from '@jest/globals';

import type { DesiredContext } from './context.js';
import { digest, savePlan } from './plan.js';
import type { ResolvedLabel } from './resolve.js';
import { Resources } from './resources.js';

const claim = {
  claimAmount: '100',
  claimSecret: new Fr(42).toString(),
  messageHash: new Fr(43).toString(),
  messageLeafIndex: '7',
};
const feeJuice = AztecAddress.fromBigIntUnsafe(5n);
let bridged = false;
let claimed = false;
let lost: string | undefined;
const bridge = jest.fn((...args: unknown[]) => {
  if (args[5] === true) {
    return Promise.resolve(bridged ? claim : undefined);
  }
  bridged = true;
  return Promise.resolve(claim);
});
const send = jest.fn(() => {
  claimed = true;
  if (lost === 'claim') {
    lost = undefined;
    return Promise.reject(new Error('lost response'));
  }
  return Promise.resolve();
});
const claimCall = jest.fn((_recipient: AztecAddress, _amount: bigint, _secret: Fr, _index: Fr) => ({ send }));
jest.unstable_mockModule('./bridge.js', () => ({ bridgeAccount: bridge }));
jest.unstable_mockModule('@aztec/noir-contracts.js/FeeJuice', () => ({
  FeeJuiceContract: { at: () => ({ methods: { claim: claimCall } }) },
}));
jest.unstable_mockModule('@aztec/aztec.js/messaging', () => ({ waitForL1ToL2MessageReady: () => Promise.resolve() }));
const { addClaimFpc } = await import('./claim_fpc.js');
const { applyResources } = await import('./apply.js');
const identity = { environment: 'staging', desiredDigest: digest('spec'), implementationDigest: digest('code') };

beforeEach(() => {
  bridged = false;
  claimed = false;
  lost = undefined;
  jest.clearAllMocks();
});

async function fixture() {
  const graph = new Resources();
  const prerequisite = graph.add({
    declaration: { id: 'operator', kind: 'l2-account', operation: 'converge', dependencies: [], inputs: {} },
    observe: () => ({ state: true, complete: true, delta: {} }),
  });
  let published = false;
  let initialized = false;
  let configurationHash: string | null = null;
  const configHash = digest('config');
  const nullifier = await siloNullifier(
    feeJuice,
    await computeFeeJuiceMessageNullifier(Fr.fromHexString(claim.messageHash), Fr.fromHexString(claim.claimSecret)),
  );
  const witness = jest.fn((_block: unknown, value: Fr) =>
    Promise.resolve(claimed && value.equals(nullifier) ? {} : undefined),
  );
  const label = {
    version: 'fresh',
    inputs: { fpcBeneficiary: AztecAddress.fromBigIntUnsafe(6n).toString() },
    node: { getProtocolContractAddresses: () => Promise.resolve({ feeJuice }), getNullifierMembershipWitness: witness },
  } as unknown as ResolvedLabel;
  const context = { spec: { zkMoney: { claimFpc: { feeJuiceAmount: '100', fundingAttempt: 0 } } } } as DesiredContext;
  const run = jest.fn((operation: 'inspect' | 'deploy' | 'configure') => {
    if (operation === 'deploy') {
      published = true;
      if (lost !== 'publication') {
        initialized = true;
      }
    }
    if (operation === 'configure') {
      configurationHash = configHash;
    }
    if (operation !== 'inspect' && (lost === operation || lost === 'publication')) {
      lost = undefined;
      return Promise.reject(new Error('lost response'));
    }
    return Promise.resolve({ published, initialized, configurationHash });
  });
  const ids = addClaimFpc(graph, context, label, {
    operator: {
      id: prerequisite,
      address: AztecAddress.fromBigIntUnsafe(7n),
      load: () => Promise.resolve({ wallet: {} as never, address: AztecAddress.fromBigIntUnsafe(7n) }),
    },
    dependencies: [],
    inputs: { classId: 'reviewed', password: { version: '3' } },
    configurationHash: configHash,
    run,
  });
  const plan = savePlan({ ...identity, targets: [], nodes: await graph.observe() });
  return {
    graph,
    plan,
    run,
    ids,
    witness,
    nullifier,
    setConfiguration: (value: string) => {
      configurationHash = value;
    },
  };
}

test.each(['publication', 'deploy', 'configure', 'claim'])(
  'saved ClaimFPC plan resumes after lost %s response',
  async stage => {
    const f = await fixture();
    lost = stage;
    await expect(applyResources(f.plan, f.graph, identity, () => {})).rejects.toThrow('lost response');
    await applyResources(f.plan, f.graph, identity, () => {});
    for (const id of f.ids) {
      expect((await f.graph.byId.get(id)!.observe()).complete).toBe(true);
    }
    expect(f.run.mock.calls.filter(([operation]) => operation === 'deploy')).toHaveLength(
      stage === 'publication' ? 2 : 1,
    );
    expect(f.run.mock.calls.filter(([operation]) => operation === 'configure')).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(f.witness).toHaveBeenCalledWith('latest', f.nullifier);
    expect(JSON.stringify(f.plan)).not.toContain(claim.claimSecret);
  },
);

test('a claimed deposit stays complete after the recipient has spent its balance', async () => {
  const f = await fixture();
  await applyResources(f.plan, f.graph, identity, () => {});
  await applyResources(f.plan, f.graph, identity, () => {});
  expect(send).toHaveBeenCalledTimes(1);
  expect(claimCall).toHaveBeenCalledWith(AztecAddress.fromBigIntUnsafe(6n), 100n, new Fr(42), new Fr(7));
});

test('a different immutable configuration blocks all writes', async () => {
  const f = await fixture();
  f.setConfiguration(digest('different'));
  await expect(applyResources(f.plan, f.graph, identity, () => {})).rejects.toThrow('another immutable configuration');
  expect(f.run.mock.calls.every(([operation]) => operation === 'inspect')).toBe(true);
  expect(send).not.toHaveBeenCalled();
});

test('a bad bridge record prevents an earlier L1 mutation in the same plan', async () => {
  const f = await fixture();
  const write = jest.fn(() => Promise.resolve());
  f.graph.add({
    declaration: { id: 'aaa-l1', kind: 'l1-contract', operation: 'converge', dependencies: [], inputs: {} },
    observe: () => ({ state: false, complete: false, delta: {} }),
    apply: write,
  });
  const plan = savePlan({ ...identity, targets: [], nodes: await f.graph.observe() });
  bridge.mockRejectedValueOnce(new Error('saved bridge nonce consumed'));
  await expect(applyResources(plan, f.graph, identity, () => {})).rejects.toThrow('nonce consumed');
  expect(write).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
