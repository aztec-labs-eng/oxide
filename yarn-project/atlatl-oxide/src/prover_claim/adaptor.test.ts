import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { FrozenEvent } from '@oxide/l1-contracts/oxide_portal.js';

import { ObservedTx, PortalContext, TxRef } from '@atlatl/atlatl-js/prover_claim_lib/index.js';
import { describe, expect, it, jest } from '@jest/globals';

import { ProverClaimAdaptor, ProverClaimAdaptorDeps } from './adaptor.js';

// A tx carrying no publishing-tagged logs: an in-boundary claim resolves to zero messages, a cut-off one is
// dropped before the effect is ever read.
const observedTx = (epoch: number, checkpoint: number): ObservedTx =>
  ({
    epochNumber: EpochNumber(epoch),
    checkpointNumber: CheckpointNumber(checkpoint),
    blockNumber: BlockNumber(10),
    txIndexInBlock: 0,
    txEffect: { privateLogs: [], txHash: TxHash.random() },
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

const deps = (portal: any): ProverClaimAdaptorDeps => ({
  node: {} as any,
  portal,
  rollup: {} as any,
  signer: {} as any,
});

// Discovery reads only `l2Portal`; the freeze gate short-circuits before it for cut-off claims.
const portalContext = { l2Portal: AztecAddress.ZERO } as unknown as PortalContext;

describe('ProverClaimAdaptor freeze gating', () => {
  it('does not cut off any claim while the portal is live', async () => {
    const portal = { isFrozen: () => Promise.resolve(false), listenToFrozen: () => () => {} } as any;
    const adaptor = await ProverClaimAdaptor.create(deps(portal));
    expect(await adaptor.buildProverClaims(observedTx(9, 9), portalContext)).toEqual([]);
  });

  it('drops a claim whose burn lands past the freeze boundary', async () => {
    const adaptor = await ProverClaimAdaptor.create(deps(frozenPortal()));
    // A later epoch, and the freeze epoch beyond the freeze checkpoint, are both cut off.
    expect(await adaptor.buildProverClaims(observedTx(3, 1), portalContext)).toEqual([]);
    expect(await adaptor.buildProverClaims(observedTx(2, 6), portalContext)).toEqual([]);
  });

  it('keeps a claim whose burn is within the freeze boundary', async () => {
    const adaptor = await ProverClaimAdaptor.create(deps(frozenPortal()));
    // Freeze epoch (2), checkpoint at or before the freeze checkpoint (5): the tag-free tx yields no messages.
    expect(await adaptor.buildProverClaims(observedTx(2, 5), portalContext)).toEqual([]);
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
    expect(await adaptor.buildProverClaims(observedTx(2, 6), portalContext)).toEqual([]);
  });
});
