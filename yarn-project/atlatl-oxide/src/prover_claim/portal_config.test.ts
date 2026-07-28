import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { computeL2ToL1MessageHash } from '@aztec/stdlib/hash';
import { TxHash } from '@aztec/stdlib/tx';

import { computeSiloedWithdrawalTag } from '@oxide/oxide-client/published_withdrawal.js';
import { getWithdrawContentHash } from '@oxide/oxide-lib/content_hash.js';

import { ProfitablePartialEpochPolicy } from '@atlatl/atlatl-js/profitable_partial_epoch_policy/index.js';
import { beforeAll, describe, expect, it } from '@jest/globals';

import { createPortalConfig } from './portal_config.js';

// Identity price oracle: token/native prices pass through, so profit is exactly tip - gas.
const priceOracle = {
  getGasCost: (g: bigint) => Promise.resolve(g),
  getBaseFee: () => Promise.resolve(0n),
  getNativeTokenPrice: (c: bigint) => Promise.resolve(c),
  getTokenPrice: (_t: EthAddress, amt: bigint) => Promise.resolve(amt),
} as any;

const binding = { rollupVersion: new Fr(1), chainId: new Fr(31337), epochDuration: 32 };

// Dwarfs the coarse claim-batch + proof-submission gas estimate, so discovery alone decides `submit`.
const PROVER_TIP = 10n ** 15n;

let l2Portal: AztecAddress;
let siloedTag: Fr;

beforeAll(async () => {
  l2Portal = await AztecAddress.random();
  siloedTag = await computeSiloedWithdrawalTag(l2Portal);
});

const livePortal = () =>
  ({
    address: EthAddress.random(),
    getL2Portal: () => Promise.resolve(l2Portal),
    getUnderlying: () => Promise.resolve(EthAddress.random()),
    isFrozen: () => Promise.resolve(false),
    listenToFrozen: () => () => {},
  }) as any;

// Frozen at epoch 2, checkpoint 5.
const frozenPortal = () =>
  ({
    ...livePortal(),
    isFrozen: () => Promise.resolve(true),
    getFreezeCheckpointNumber: () => Promise.resolve(CheckpointNumber(5)),
    getFreezeEpochNumber: () => Promise.resolve(EpochNumber(2)),
    getFreezeCheckpointCount: () => Promise.resolve(5n),
  }) as any;

/** A checkpoint holding one tx that burns one tipped withdrawal, log and out-message consistent. */
const withdrawalCheckpoint = (l1Portal: EthAddress, checkpoint: number) => {
  const l1Recipient = EthAddress.random();
  const amount = 10n * PROVER_TIP;
  const processorTip = 0n;
  const randomness = Fr.random();
  const log = {
    fields: [
      siloedTag,
      l1Recipient.toField(),
      new Fr(amount),
      new Fr(processorTip),
      new Fr(PROVER_TIP),
      randomness,
      Fr.ZERO,
      Fr.ZERO,
      Fr.ZERO,
      Fr.ZERO,
    ],
  };
  const message = computeL2ToL1MessageHash({
    l2Sender: l2Portal,
    l1Recipient: l1Portal,
    content: getWithdrawContentHash(l1Recipient, amount, processorTip, PROVER_TIP, randomness),
    rollupVersion: binding.rollupVersion,
    chainId: binding.chainId,
  });
  const txEffect = { privateLogs: [log], l2ToL1Msgs: [message], txHash: TxHash.random() };
  return {
    number: CheckpointNumber(checkpoint),
    archive: { root: Fr.random() },
    blocks: [{ number: BlockNumber(checkpoint), body: { txEffects: [txEffect] } }],
  } as any;
};

// Nothing is covered by a prior first prover, so every discovered claim survives filtering.
const pool = {
  client: { getBlockNumber: () => Promise.resolve(0n) },
  firstProver: () => Promise.resolve(EthAddress.ZERO),
} as any;

const makePolicy = async (portal: any) => {
  const config = await createPortalConfig({
    portal,
    subsidyManager: EthAddress.random(),
    subsidyModel: { quoteBatch: () => Promise.resolve({ subsidy: 0n }) } as any,
  });
  return new ProfitablePartialEpochPolicy({
    binding,
    pool,
    portals: [config],
    priceOracle,
  });
};

describe('ProfitablePartialEpochPolicy.shouldSubmit freeze gating', () => {
  it('submits for a live portal whose withdrawal tip clears the profit threshold', async () => {
    const portal = livePortal();
    const policy = await makePolicy(portal);
    const decision = await policy.shouldSubmit({
      epoch: EpochNumber(2),
      checkpoints: [withdrawalCheckpoint(portal.address, 6)],
    });
    expect(decision.submit).toBe(true);
    expect(decision.details?.claimCount).toBe(1);
  });

  it('does not submit for a post-freeze withdrawal: its reward is unpayable, so it is not income', async () => {
    const portal = frozenPortal();
    const policy = await makePolicy(portal);
    // Same withdrawal, burned past the freeze boundary (freeze epoch 2, checkpoint 6 > freeze checkpoint 5).
    const decision = await policy.shouldSubmit({
      epoch: EpochNumber(2),
      checkpoints: [withdrawalCheckpoint(portal.address, 6)],
    });
    expect(decision.submit).toBe(false);
    // The freeze cuts the burn off, so discovery finds nothing claimable — the prefix is never priced.
    expect(decision.reason).toBe('no claimable tips');
  });

  it('still submits for a frozen portal when the burn is within the freeze boundary', async () => {
    const portal = frozenPortal();
    const policy = await makePolicy(portal);
    const decision = await policy.shouldSubmit({
      epoch: EpochNumber(2),
      checkpoints: [withdrawalCheckpoint(portal.address, 5)],
    });
    expect(decision.submit).toBe(true);
    expect(decision.details?.claimCount).toBe(1);
  });
});
