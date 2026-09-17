import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { TxHash } from '@aztec/stdlib/tx';

import { FrozenEvent } from '@oxide/l1-contracts/oxide_portal.js';
import { WithdrawalRecord } from '@oxide/oxide-lib/types.js';

import { ObservedTx, TxRef } from '@atlatl/atlatl-js/prover_claim_lib/index.js';
import { describe, expect, it, jest } from '@jest/globals';

import { ProverClaimAdaptor, ProverClaimAdaptorDeps, ProverClaimDiscoveryAdaptor } from './adaptor.js';

const withdrawal = (): WithdrawalRecord => ({
  l1Recipient: EthAddress.random(),
  amount: 1000n,
  processorTip: 100n,
  proverTip: 10n,
  randomness: Fr.random(),
  signature: { sLo: Fr.ZERO, sHi: Fr.ZERO, rLo: Fr.ZERO, rHi: Fr.ZERO },
});

/** Every burn tx the test observes carries this one withdrawal. */
const withdrawalsOf = () => Promise.resolve([withdrawal()]);

const observedTx = (epoch: number, checkpoint: number): ObservedTx =>
  ({
    epochNumber: EpochNumber(epoch),
    checkpointNumber: CheckpointNumber(checkpoint),
    blockNumber: BlockNumber(10),
    txIndexInBlock: 0,
    txEffect: { txHash: TxHash.random() },
  }) as any;

const txRef = (epoch: number, checkpoint: number): TxRef => ({
  epochNumber: EpochNumber(epoch),
  checkpointNumber: CheckpointNumber(checkpoint),
  blockNumber: BlockNumber(10),
  txHash: TxHash.random(),
});

// Frozen at epoch 2, checkpoint 5, with the outbox filled to depth 5 at the freeze.
const frozenPortal = (onFrozen?: (cb: (event: FrozenEvent) => unknown) => void) =>
  ({
    isFrozen: () => Promise.resolve(true),
    getFreezeCheckpointNumber: () => Promise.resolve(CheckpointNumber(5)),
    getFreezeEpochNumber: () => Promise.resolve(EpochNumber(2)),
    getFreezeCheckpointCount: () => Promise.resolve(5n),
    listenToFrozen: (cb: (event: FrozenEvent) => unknown) => {
      onFrozen?.(cb);
      return () => {};
    },
  }) as any;

const livePortal = () => ({ isFrozen: () => Promise.resolve(false), listenToFrozen: () => () => {} }) as any;

const deps = (portal: any): ProverClaimAdaptorDeps => ({
  node: {} as any,
  portal,
  rollup: {} as any,
  signer: {} as any,
  withdrawalsOf,
});

describe('ProverClaimDiscoveryAdaptor freeze gating', () => {
  it('discovers a claim on a live portal', async () => {
    const adaptor = await ProverClaimDiscoveryAdaptor.create({ portal: livePortal(), withdrawalsOf });
    expect(await adaptor.buildProverClaims(observedTx(9, 9))).toHaveLength(1);
  });

  it('drops a claim whose burn lands past the freeze boundary', async () => {
    const adaptor = await ProverClaimDiscoveryAdaptor.create({ portal: frozenPortal(), withdrawalsOf });
    // A later epoch, and the freeze epoch beyond the freeze checkpoint, are both cut off.
    expect(await adaptor.buildProverClaims(observedTx(3, 1))).toEqual([]);
    expect(await adaptor.buildProverClaims(observedTx(2, 6))).toEqual([]);
  });

  it('keeps a claim whose burn is within the freeze boundary', async () => {
    const adaptor = await ProverClaimDiscoveryAdaptor.create({ portal: frozenPortal(), withdrawalsOf });
    // Freeze epoch (2), checkpoint at or before the freeze checkpoint (5): still payable, still discovered.
    expect(await adaptor.buildProverClaims(observedTx(2, 5))).toHaveLength(1);
  });

  it('drops a claim once a freeze lands after creation', async () => {
    let onFrozen: ((event: FrozenEvent) => unknown) | undefined;
    const portal = {
      isFrozen: () => Promise.resolve(false),
      listenToFrozen: (cb: (event: FrozenEvent) => unknown) => {
        onFrozen = cb;
        return () => {};
      },
    } as any;
    const adaptor = await ProverClaimDiscoveryAdaptor.create({ portal, withdrawalsOf });
    const tx = observedTx(2, 6);
    expect(await adaptor.buildProverClaims(tx)).toHaveLength(1);

    onFrozen!({
      checkpointNumber: CheckpointNumber(5),
      epochNumber: EpochNumber(2),
      archive: Fr.random(),
      freezeCheckpointCount: 5n,
    });
    expect(await adaptor.buildProverClaims(tx)).toEqual([]);
  });
});

describe('ProverClaimAdaptor freeze gating', () => {
  it('does not cut off any claim while the portal is live', async () => {
    const adaptor = await ProverClaimAdaptor.create(deps(livePortal()));
    expect(await adaptor.buildProverClaims(observedTx(9, 9))).toHaveLength(1);
  });

  it('drops a claim whose burn lands past the freeze boundary', async () => {
    const adaptor = await ProverClaimAdaptor.create(deps(frozenPortal()));
    // A later epoch, and the freeze epoch beyond the freeze checkpoint, are both cut off.
    expect(await adaptor.buildProverClaims(observedTx(3, 1))).toEqual([]);
    expect(await adaptor.buildProverClaims(observedTx(2, 6))).toEqual([]);
  });

  it('keeps a claim whose burn is within the freeze boundary', async () => {
    const adaptor = await ProverClaimAdaptor.create(deps(frozenPortal()));
    // Freeze epoch (2), checkpoint at or before the freeze checkpoint (5).
    expect(await adaptor.buildProverClaims(observedTx(2, 5))).toHaveLength(1);
  });

  it('returns an error result for a cut-off claim without fetching its archive', async () => {
    const rollup = { archiveAt: jest.fn() } as any;
    const adaptor = await ProverClaimAdaptor.create({ ...deps(frozenPortal()), rollup });
    // Freeze epoch (2) beyond the freeze checkpoint (5): the claim is excluded before any assembly work.
    const result = await adaptor.buildProverClaimData(txRef(2, 6), 0, 10n, {} as any);
    expect(result.status).toBe('error');
    expect(rollup.archiveAt).not.toHaveBeenCalled();
  });

  it('catches a freeze that lands during startup, between subscribing and the isFrozen read', async () => {
    let onFrozen: ((event: FrozenEvent) => unknown) | undefined;
    const portal = {
      listenToFrozen: (cb: (event: FrozenEvent) => unknown) => {
        onFrozen = cb;
        return () => {};
      },
      // The Frozen event fires while `isFrozen()` is awaited; the listener attached first must capture it even
      // though this read returns false.
      isFrozen: () => {
        onFrozen!({
          checkpointNumber: CheckpointNumber(5),
          epochNumber: EpochNumber(2),
          archive: Fr.random(),
          freezeCheckpointCount: 5n,
        });
        return Promise.resolve(false);
      },
      getFreezeCheckpointNumber: () => Promise.resolve(CheckpointNumber(5)),
      getFreezeEpochNumber: () => Promise.resolve(EpochNumber(2)),
      getFreezeCheckpointCount: () => Promise.resolve(5n),
    } as any;
    const adaptor = await ProverClaimAdaptor.create(deps(portal));
    expect(await adaptor.buildProverClaims(observedTx(2, 6))).toEqual([]);
  });
});
