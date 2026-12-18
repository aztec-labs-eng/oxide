import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { ContractInitializationStatus } from '@aztec-labs/aztec.js/wallet';
import { computeContractAddressFromInstance } from '@aztec-labs/stdlib/contract';
import { deriveStorageSlotInMap } from '@aztec-labs/stdlib/hash';
import { PublicKeys } from '@aztec-labs/stdlib/keys';

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import type { VerificationSeed } from '../bridge_factory/parse_bridge_factory_seed.js';
import {
  type BuiltVerification,
  type VerificationContract,
  type VerificationDeployment,
  boundVerification,
  builtVerificationArtifacts,
  countryCodes,
  predictVerification,
  publishDepositLimits,
  publishVerification,
  requireVerificationGrowth,
  verifyDepositLimits,
  verifyPublishedVerification,
  verifyVerificationState,
} from '../bridge_factory/verification.js';
import { rootBindings } from '../deployment/prepare_root_bindings.js';
import { root } from '../lib/commands.js';
import { verificationSeed, verifiedFactory } from './fixtures.js';

const needsArtifacts = {
  skip: existsSync(path.join(root, 'dist/l2_verification/artifacts/DepositAuth.json'))
    ? false
    : 'needs dist/l2_verification',
};
const factoryId = 'bfc-zkp1';
const owner = AztecAddress.fromNumberUnsafe(7);
const portal = `0x${'5'.repeat(40)}`;

// The seed with a second policy on its provider, a second provider, and a tier for each new policy.
function grown(seed: VerificationSeed): VerificationSeed {
  const [provider] = seed.providers;
  const policy = { ...provider!.policies[0]!, duration: '86400', excludedCountries: ['IRN', 'PRK'] };
  return {
    providers: [
      { ...provider!, policies: [...provider!.policies, policy] },
      { service: { ...provider!.service, domain: 'other.zk.money' }, policies: [policy] },
    ],
    tiers: [...seed.tiers, { provider: 1, policy: 0 }, { provider: 0, policy: 1 }],
  };
}

const contractsOf = (verification: VerificationDeployment) => [
  verification.depositAuth,
  ...verification.providers.map(provider => provider.credentials),
];

// The instance that a recorded contract names.
async function instanceOf(contract: VerificationContract) {
  const preimage = {
    version: 2 as const,
    salt: Fr.fromString(contract.salt),
    deployer: AztecAddress.ZERO,
    originalContractClassId: Fr.fromString(contract.classId),
    currentContractClassId: Fr.fromString(contract.classId),
    initializationHash: Fr.fromString(contract.initializationHash),
    immutablesHash: Fr.ZERO,
    publicKeys: PublicKeys.default(),
  };
  return { ...preimage, address: await computeContractAddressFromInstance(preimage) };
}

test('the excluded countries take the 24-bit form of create_policy', () => {
  // The form of the zkPassport e2e test: North Korea, then zeros.
  assert.deepEqual(countryCodes(['PRK']), [0x50524b, ...Array<number>(15).fill(0)]);
  assert.deepEqual(countryCodes(['PRK', 'RUS']).slice(0, 3), [0x50524b, 0x525553, 0]);
});

test(
  'the DepositAuth address depends on the bridge factory, not on its providers, policies and tiers',
  needsArtifacts,
  async () => {
    const built = await builtVerificationArtifacts();
    const seed = verificationSeed;
    const predict = (value: VerificationSeed, id = factoryId) =>
      predictVerification(built, 'zkpassport', id, owner.toString(), value);
    const expected = await predict(seed);
    const more = await predict(grown(seed));
    // New providers, policies and tiers keep the DepositAuth and the earlier providers.
    assert.equal(more.depositAuth.address, expected.depositAuth.address);
    assert.deepEqual(more.providers[0]!.credentials, expected.providers[0]!.credentials);
    assert.equal(new Set(contractsOf(more).map(contract => contract.address)).size, 3);
    // A provider commits to its service, and another bridge factory has other contracts.
    for (const service of [
      { ...seed.providers[0]!.service, domain: 'other.zk.money' },
      { ...seed.providers[0]!.service, devMode: !seed.providers[0]!.service.devMode },
    ]) {
      const other = await predict({ ...seed, providers: [{ ...seed.providers[0]!, service }] });
      assert.notEqual(other.providers[0]!.credentials.address, expected.providers[0]!.credentials.address);
      assert.equal(other.depositAuth.address, expected.depositAuth.address);
    }
    const otherFactory = await predict(seed, 'bfc-zkp2');
    for (const [index, contract] of contractsOf(otherFactory).entries())
      assert.notEqual(contract.address, contractsOf(expected)[index]!.address);

    // The bindings must give the contracts of the seed, and none to a bridge factory without them.
    assert.deepEqual(await boundVerification(built, 'zkpassport', factoryId, seed, expected), expected);
    await assert.rejects(
      boundVerification(built, 'zkpassport', factoryId, seed, more),
      /differ from the ones its seed gives/,
    );
    await assert.rejects(boundVerification(built, 'zkpassport', factoryId, undefined, expected), /which has none/);

    // Each contract must be published, also the contract of a later provider.
    const published = new Set<string>();
    const instances = new Map<string, unknown>();
    for (const contract of contractsOf(more)) instances.set(contract.address, await instanceOf(contract));
    const node = {
      getContract: (address: AztecAddress) =>
        Promise.resolve(published.has(address.toString()) ? (instances.get(address.toString()) as never) : undefined),
    };
    for (const contract of contractsOf(expected)) published.add(contract.address);
    assert.equal(await verifyPublishedVerification(node, expected), true);
    assert.equal(await verifyPublishedVerification(node, more), false, 'the second provider is not published');
    // The recorded instance must give the recorded address: another owner gives another initialization hash.
    await assert.rejects(
      verifyPublishedVerification(node, {
        ...expected,
        depositAuth: { ...expected.depositAuth, initializationHash: Fr.random().toString() },
      }),
      /is not the instance its class, salt and initializer give/,
    );
  },
);

test('the root refuses the L2 contracts of another owner', needsArtifacts, async () => {
  const built = await builtVerificationArtifacts();
  const predict = (from: AztecAddress) =>
    predictVerification(built, 'zkpassport', factoryId, from.toString(), verificationSeed);
  // The prediction takes the recorded owner, and the L2 step published the contracts of another account.
  const predicted = { bridgeFactory: {}, bridgeFactoryL2: { verification: await predict(owner) }, bridges: {} };
  const published = await predict(AztecAddress.fromNumberUnsafe(8));
  assert.throws(
    () => rootBindings(predicted as never, { verification: published, bridges: {} }),
    /the L2 contracts of the bridge factory differ from their prediction/,
  );
});

test('the L2 contracts of a bridge factory keep their record, and their lists only grow', () => {
  const recorded = verifiedFactory.record.verification as VerificationDeployment;
  const [provider] = recorded.providers;
  const policy = { ...provider!.policies[0]!, excludedCountries: ['IRN'] };
  const other = {
    ...provider!,
    credentials: { ...provider!.credentials, address: `0x${'e'.repeat(64)}` },
    policies: [policy],
  };
  const appended = {
    ...recorded,
    providers: [{ ...provider!, policies: [...provider!.policies, policy] }, other],
    tiers: [...recorded.tiers, { provider: 1, policy: 0 }],
  };
  for (const next of [recorded, appended]) requireVerificationGrowth(recorded, next);
  for (const [next, error] of [
    [{ ...recorded, providers: [{ ...provider!, policies: [policy] }] }, /policies only grow/],
    [
      { ...recorded, providers: [{ ...provider!, service: { ...provider!.service, devMode: false } }] },
      /provider 0 .* a provider is fixed/,
    ],
    [{ ...appended, providers: [other, provider!] }, /provider 0 .* a provider is fixed/],
    [{ ...recorded, providers: [] }, /provider 0 .* a provider is fixed/],
    [{ ...recorded, tiers: [{ provider: 1, policy: 0 }] }, /tiers only grow/],
    [{ ...recorded, depositAuth: other.credentials }, /the owner and the DepositAuth .* are fixed/],
    [{ ...recorded, owner: `0x${'2'.repeat(64)}` }, /the owner and the DepositAuth .* are fixed/],
  ] as const)
    assert.throws(() => requireVerificationGrowth(recorded, next as VerificationDeployment), error);
});

// What the L2 holds at one tip: the fields of each policy of each ZkPassportCredentials contract, as create_policy
// takes them, the fields of each tier of the DepositAuth, and each limit, keyed by tier and Portal.
type Tip = { policies: Map<string, Fr[][]>; tiers: Fr[][]; limits: Map<string, Fr> };
const copy = (tip: Tip): Tip => ({
  policies: new Map([...tip.policies].map(([address, policies]) => [address, [...policies]])),
  tiers: [...tip.tiers],
  limits: new Map(tip.limits),
});

// The public storage of `tip`, with the layout of the built artifacts. A policy keeps its duration, its rule of one
// account per passport, its binding period and its namespace from its slot on, and its excluded codes in another map.
async function storageOf(built: BuiltVerification, depositAuth: string, tip: Tip): Promise<Map<string, Fr>> {
  const storage = new Map<string, Fr>();
  const slotOf = (name: keyof BuiltVerification, variable: string) => built[name].artifact.storageLayout[variable]!.slot;
  const key = (value: number) => ({ toField: () => new Fr(value) });
  const put = (address: string, slot: Fr, fields: Fr[]) =>
    fields.forEach((field, offset) => storage.set(`${address}:${slot.add(new Fr(offset)).toString()}`, field));
  for (const [address, policies] of tip.policies) {
    put(address, slotOf('credentials', 'policy_count'), [new Fr(policies.length)]);
    for (const [id, fields] of policies.entries()) {
      put(address, await deriveStorageSlotInMap(slotOf('credentials', 'policies'), key(id)), fields.slice(0, 4));
      put(address, await deriveStorageSlotInMap(slotOf('credentials', 'excluded_nationalities'), key(id)), fields.slice(4));
    }
  }
  put(depositAuth, slotOf('depositAuth', 'tier_count'), [new Fr(tip.tiers.length)]);
  for (const [id, fields] of tip.tiers.entries())
    put(depositAuth, await deriveStorageSlotInMap(slotOf('depositAuth', 'tiers'), key(id)), fields);
  for (const [entry, limit] of tip.limits) {
    const [tier, at] = entry.split(':');
    const tierSlot = await deriveStorageSlotInMap(slotOf('depositAuth', 'limits'), key(Number(tier)));
    put(depositAuth, await deriveStorageSlotInMap(tierSlot, EthAddress.fromString(at!)), [limit]);
  }
  return storage;
}

// A wallet and an Aztec node over a mock L2. A transaction applies all its calls or none: a second publication of an
// instance fails, and so do a constructor of an instance that is not published, a call to a contract whose constructor
// has not run, and a policy or a tier whose ID is not the next ID. A transaction reaches the proposed and the
// checkpointed tip, as the step waits for its checkpoint. `failAt` makes the transaction with that index fail, as an
// interrupted run.
function mockL2(built: BuiltVerification, expected: VerificationDeployment) {
  const salts = new Map(contractsOf(expected).map(contract => [contract.salt, contract.address]));
  const published = new Set<string>();
  const initialized = new Set<string>();
  const empty = (): Tip => ({ policies: new Map(), tiers: [], limits: new Map() });
  const tips = { proposed: empty(), checkpointed: empty() };
  const control = { failAt: -1 };
  const sent: string[][] = [];
  const sendTx = (payload: { calls: { name: string; to: AztecAddress; args: Fr[] }[] }) => {
    if (sent.length === control.failAt) {
      control.failAt = -1;
      return Promise.reject(new Error('the run stops'));
    }
    const nowPublished = new Set(published);
    const nowInitialized = new Set(initialized);
    const tip = copy(tips.proposed);
    for (const call of payload.calls) {
      const target = call.to.toString();
      if (call.name === 'publish_for_public_execution') {
        const address = salts.get(call.args[0]!.toString())!;
        assert.ok(!nowPublished.has(address), `${address} is published already`);
        nowPublished.add(address);
        continue;
      }
      if (call.name === 'constructor') {
        assert.ok(nowPublished.has(target) && !nowInitialized.has(target), `constructor of ${target}`);
        nowInitialized.add(target);
        continue;
      }
      assert.ok(nowInitialized.has(target), `${call.name} on ${target} before its constructor`);
      if (call.name === 'create_policy') {
        const policies = tip.policies.get(target) ?? [];
        if (call.args[0]!.toNumber() !== policies.length)
          return Promise.reject(new Error('policy id is not the next id'));
        tip.policies.set(target, [...policies, call.args.slice(1)]);
      }
      if (call.name === 'add_tier') {
        if (call.args[0]!.toNumber() !== tip.tiers.length) return Promise.reject(new Error('tier id is not the next id'));
        tip.tiers.push(call.args.slice(1));
      }
      if (call.name === 'set_limit')
        tip.limits.set(`${call.args[0]!.toBigInt()}:${EthAddress.fromField(call.args[1]!).toString()}`, call.args[2]!);
    }
    sent.push(payload.calls.map(call => call.name));
    for (const address of nowPublished) published.add(address);
    for (const address of nowInitialized) initialized.add(address);
    tips.proposed = tip;
    tips.checkpointed = copy(tip);
    return Promise.resolve({ receipt: { txHash: Fr.random() } });
  };
  const wallet = {
    registerContract: () => Promise.resolve(),
    getContractClassMetadata: () => Promise.resolve({ isContractClassPubliclyRegistered: true }),
    getContractMetadata: (address: AztecAddress) =>
      Promise.resolve({
        isContractPublished: published.has(address.toString()),
        initializationStatus: initialized.has(address.toString())
          ? ContractInitializationStatus.INITIALIZED
          : ContractInitializationStatus.UNINITIALIZED,
      }),
    sendTx,
  };
  const instances = new Map<string, unknown>();
  const node = {
    getContract: async (address: AztecAddress) => {
      const contract = contractsOf(expected).find(item => item.address === address.toString());
      if (!contract || !published.has(contract.address)) return undefined;
      if (!instances.has(contract.address)) instances.set(contract.address, await instanceOf(contract));
      return instances.get(contract.address) as never;
    },
    getPublicStorageAt: async (tag: unknown, address: AztecAddress, slot: Fr) => {
      if (tag !== 'proposed' && tag !== 'checkpointed') assert.fail(`the L2 is read at ${String(tag)}`);
      const storage = await storageOf(built, expected.depositAuth.address, tips[tag]);
      return storage.get(`${address.toString()}:${slot.toString()}`) ?? Fr.ZERO;
    },
  };
  return { wallet: wallet as never, node, tips, published, initialized, control, sent };
}

// A tip as strings, to compare.
const show = (tip: Tip) => ({
  policies: [...tip.policies].map(([address, policies]) => [address, policies.map(policy => policy.map(String))]).sort(),
  tiers: tip.tiers.map(tier => tier.map(String)),
  limits: [...tip.limits].map(([entry, limit]) => [entry, String(limit)]).sort(),
});

// The fields that create_policy and add_tier take for the entries of `verification`.
function entries(verification: VerificationDeployment): Tip {
  const policies = new Map(
    verification.providers.map(provider => [
      provider.credentials.address,
      provider.policies.map(policy => [
        new Fr(BigInt(policy.duration)),
        new Fr(policy.enforceUniqueness ? 1 : 0),
        new Fr(BigInt(policy.bindingPeriod)),
        new Fr(BigInt(policy.identityNamespace)),
        ...countryCodes(policy.excludedCountries).map(code => new Fr(code)),
      ]),
    ]),
  );
  const tiers = verification.tiers.map(tier => [
    Fr.fromString(verification.providers[tier.provider]!.credentials.address),
    new Fr(tier.policy),
  ]);
  return { policies, tiers, limits: new Map() };
}

async function predictions() {
  const built = await builtVerificationArtifacts();
  const first = await predictVerification(built, 'zkpassport', factoryId, owner.toString(), verificationSeed);
  const more = await predictVerification(built, 'zkpassport', factoryId, owner.toString(), grown(verificationSeed));
  return { built, first, more };
}

test(
  'a new bridge factory gets its contracts, policies and tiers, one entry for each transaction',
  needsArtifacts,
  async () => {
    const { built, more } = await predictions();
    const l2 = mockL2(built, more);
    // Another account published the contract of the first provider and did not run its constructor.
    l2.published.add(more.providers[0]!.credentials.address);
    const request = { wallet: l2.wallet, node: l2.node, from: owner, fee: undefined, built, expected: more };
    await publishVerification(request);
    assert.deepEqual(l2.sent, [
      ['constructor', 'create_policy'],
      ['create_policy'],
      ['publish_for_public_execution', 'constructor', 'create_policy'],
      ['publish_for_public_execution', 'constructor', 'add_tier'],
      ['add_tier'],
      ['add_tier'],
    ]);
    assert.deepEqual(show(l2.tips.checkpointed), show(entries(more)));
    // A rerun sends nothing, also from an account that is not the owner.
    for (const from of [owner, AztecAddress.fromNumberUnsafe(8)]) await publishVerification({ ...request, from });
    assert.equal(l2.sent.length, 6);
    assert.equal(await verifyVerificationState(l2.node, built, more), true);
  },
);

test(
  'a recorded bridge factory sends only its new providers, policies and tiers, also after an interrupted run',
  needsArtifacts,
  async () => {
    const { built, first, more } = await predictions();
    const l2 = mockL2(built, more);
    const request = { wallet: l2.wallet, node: l2.node, from: owner, fee: undefined, built };
    await publishVerification({ ...request, expected: first });
    l2.sent.length = 0;
    l2.control.failAt = 2;
    await assert.rejects(publishVerification({ ...request, expected: more }), /the run stops/);
    await publishVerification({ ...request, expected: more });
    assert.deepEqual(l2.sent, [
      ['create_policy'],
      ['publish_for_public_execution', 'constructor', 'create_policy'],
      ['add_tier'],
      ['add_tier'],
    ]);
    assert.deepEqual(show(l2.tips.checkpointed), show(entries(more)));
  },
);

test('a run refuses an L2 that differs from the seed', needsArtifacts, async () => {
  const { built, first, more } = await predictions();
  const other = { ...more.providers[0]!.policies[0]!, excludedCountries: ['RUS'] };
  const changed = { ...first, providers: [{ ...first.providers[0]!, policies: [other] }] };
  const [tier0, tier1, tier2] = more.tiers;
  // What the L2 holds, from a complete earlier run with `held`, the L2 contracts of the run, and the error that refuses
  // the run before it sends anything. The state check of the root refuses the same L2.
  const cases: [VerificationDeployment, VerificationDeployment, RegExp][] = [
    [changed, first, /policy 0 of provider 0 on the L2 differs from the seed/],
    [{ ...more, tiers: [tier1!, tier0!, tier2!] }, more, /DepositAuth tier 0 on the L2 differs from the seed/],
    [more, { ...more, tiers: more.tiers.slice(0, 2) }, /DepositAuth tier 2 is on the L2, and the seed/],
  ];
  for (const [held, expected, error] of cases) {
    const l2 = mockL2(built, more);
    const request = { wallet: l2.wallet, node: l2.node, from: owner, fee: undefined, built };
    await publishVerification({ ...request, expected: held });
    l2.sent.length = 0;
    await assert.rejects(publishVerification({ ...request, expected }), error);
    assert.deepEqual(l2.sent, [], String(error));
    await assert.rejects(verifyVerificationState(l2.node, built, expected), error);
  }
  // An entry that is only at the proposed tip is not at the checkpointed tip that the root records. The L2 can prune
  // it, and the next entry then takes its ID, so the step sends nothing until it is checkpointed.
  const l2 = mockL2(built, more);
  const request = { wallet: l2.wallet, node: l2.node, from: owner, fee: undefined, built };
  await publishVerification({ ...request, expected: first });
  const extra = { ...first, tiers: [...first.tiers, first.tiers[0]!] };
  l2.tips.proposed.tiers.push(entries(extra).tiers[1]!);
  l2.sent.length = 0;
  await assert.rejects(
    publishVerification({ ...request, expected: { ...more, tiers: extra.tiers } }),
    /the tiers of the DepositAuth on the L2 are not checkpointed; run the root again/,
  );
  assert.deepEqual(l2.sent, []);
  assert.equal(await verifyVerificationState(l2.node, built, extra), false);
  l2.tips.checkpointed = copy(l2.tips.proposed);
  assert.equal(await verifyVerificationState(l2.node, built, extra), true);
});

test(
  'the limit step sets each limit once, one for each transaction, for a recorded bridge as for a new one',
  needsArtifacts,
  async () => {
    const { built, more } = await predictions();
    const limits = { '0': '1000', '2': '3000' };
    // The limits of the three tiers on the L2 at the proposed and the checkpointed tip, the limits of the seed, and
    // what the step sends and gives, or the error that refuses it.
    for (const [proposed, checkpointed, seed, outcome] of [
      [[0n, 0n, 0n], [0n, 0n, 0n], limits, { sent: [['set_limit'], ['set_limit']], result: limits }],
      // An earlier run set the limit of tier 0 and stopped.
      [[1000n, 0n, 0n], [1000n, 0n, 0n], limits, { sent: [['set_limit']], result: limits }],
      [[1000n, 0n, 3000n], [1000n, 0n, 3000n], limits, { sent: [], result: limits }],
      [[1000n, 0n, 3000n], [1000n, 0n, 0n], limits, /are not checkpointed; run the root again/],
      [[0n, 0n, 0n], [0n, 0n, 0n], undefined, { sent: [], result: undefined }],
      [[7n, 0n, 0n], [7n, 0n, 0n], limits, /tier 0 has the limit 7 at the Portal of bridge brg-dai, and its seed has 1000/],
      [[1000n, 5n, 0n], [1000n, 5n, 0n], limits, /tier 1 has the limit 5 .*, and its seed has none/],
      [[0n, 0n, 0n], [0n, 0n, 0n], { '3': '1000' }, /a limit names tier 3, and the bridge factory has 3 tiers/],
    ] as const) {
      const l2 = mockL2(built, more);
      l2.published.add(more.depositAuth.address);
      l2.initialized.add(more.depositAuth.address);
      for (const [tier, limit] of proposed.entries()) if (limit) l2.tips.proposed.limits.set(`${tier}:${portal}`, new Fr(limit));
      for (const [tier, limit] of checkpointed.entries())
        if (limit) l2.tips.checkpointed.limits.set(`${tier}:${portal}`, new Fr(limit));
      const depositAuth = { wallet: l2.wallet, node: l2.node, from: owner, fee: undefined, built, verification: more };
      const step = publishDepositLimits({ bridgeId: 'brg-dai', portal, limits: seed, depositAuth });
      const row = `${proposed.join('/')} ${checkpointed.join('/')} ${JSON.stringify(seed)}`;
      if (outcome instanceof RegExp) await assert.rejects(step, outcome, row);
      else {
        assert.deepEqual(await step, outcome.result, row);
        assert.deepEqual(l2.sent, outcome.sent, row);
        assert.equal(await verifyDepositLimits(l2.node, built, more, portal, seed, 'checkpointed'), true, row);
      }
    }
  },
);
