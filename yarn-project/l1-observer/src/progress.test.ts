import { describe, expect, it } from '@jest/globals';
import { type Address, type PublicClient, getAddress } from 'viem';

import { parseManifest } from './deployment_manifest.js';
import type { EventStateStore, L1EventStats } from './l1_events.js';
import { updateProgress } from './progress.js';
import { emptyProtocolEventCounts } from './protocol_events.js';

const PORTAL = '0x0000000000000000000000000000000000000002' as Address;
const ROLLUP = getAddress('0x00000000000000000000000000000000000000ee');
const NOW = 1_700_010_000n;

describe('updateProgress', () => {
  it('records when the proven checkpoint advances and ages it while it stands still', async () => {
    const store = new FakeStore();
    const first = await updateProgress({ ...base(store, 40n), state: state() });
    expect(first.state.provenCheckpoints).toEqual([{ rollup: ROLLUP, number: 40n, changedAt: NOW }]);
    expect(first.provenAgeSeconds).toBe(0);

    const later = await updateProgress({ ...base(store, 40n), state: first.state, nowSeconds: NOW + 7_200n });
    expect(later.provenAgeSeconds).toBe(7_200);

    const advanced = await updateProgress({ ...base(store, 41n), state: later.state, nowSeconds: NOW + 7_300n });
    expect(advanced.provenAgeSeconds).toBe(0);
    expect(store.saved).toHaveLength(2);
  });

  it('ages FPC funding only while a funder offers a bounty, and resets on Funded', async () => {
    const store = new FakeStore();
    const stored = { ...state(), fpcLastFundedAt: NOW - 90_000n };

    const waiting = await updateProgress({ ...base(store, 40n), state: stored, fpcBountyOffered: true });
    expect(waiting.fpcUnfundedAgeSeconds).toBe(90_000);

    const idle = await updateProgress({ ...base(store, 40n), state: stored, fpcBountyOffered: false });
    expect(idle.fpcUnfundedAgeSeconds).toBe(0);

    const funded = await updateProgress({
      ...base(store, 40n),
      state: { ...stored, protocolEvents: { ...emptyProtocolEventCounts(), ['fpc_funded']: 1 } },
      fpcBountyOffered: true,
    });
    expect(funded.fpcUnfundedAgeSeconds).toBe(0);
    expect(funded.state.fpcLastFundedAt).toBe(NOW);
  });
});

function base(store: FakeStore, proven: bigint) {
  return {
    client: new FakeClient(proven) as unknown as PublicClient,
    manifest: parseManifest('https://manifests.example/dev.v4.json', {
      schemaVersion: '4',
      deployments: [
        {
          portal: PORTAL,
          label: 'v1',
          chainId: '11155111',
          token: '0x0000000000000000000000000000000000000001',
          sipaFactory: '0x0000000000000000000000000000000000000004',
          accountFactory: '0x0000000000000000000000000000000000000005',
          nameRegistry: '0x0000000000000000000000000000000000000006',
          depositSubsidy: '0x0000000000000000000000000000000000000007',
          withdrawalSubsidy: '0x0000000000000000000000000000000000000008',
          proverSubsidy: '0x0000000000000000000000000000000000000009',
          fpcFunder: '0x000000000000000000000000000000000000000a',
        },
      ],
    }),
    store,
    nowSeconds: NOW,
    fpcBountyOffered: false,
  };
}

function state(): L1EventStats {
  return {
    depositCount: 0n,
    depositVolume: 0n,
    withdrawalCount: 0n,
    withdrawalVolume: 0n,
    refundCount: 0n,
    refundVolume: 0n,
    registrationCount: 0n,
    registrationFees: 0n,
    tipReleasedCount: 0n,
    tipReleasedVolume: 0n,
    registrationControllers: [],
    knownPortals: [],
    provenCheckpoints: [],
  };
}

class FakeStore implements EventStateStore {
  readonly saved: L1EventStats[] = [];

  load(): Promise<L1EventStats> {
    return Promise.resolve(state());
  }

  save(value: L1EventStats): Promise<void> {
    this.saved.push(value);
    return Promise.resolve();
  }
}

class FakeClient {
  constructor(private readonly proven: bigint) {}

  readContract(args: { functionName: string }): Promise<Address | bigint> {
    return Promise.resolve(args.functionName === 'ROLLUP' ? ROLLUP : this.proven);
  }
}
