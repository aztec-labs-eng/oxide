import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type { Address, Hex } from 'viem';

import { PublishWorker } from './publish_worker.js';
import type { ResolutionPublisher } from './resolution_publisher.js';
import { type ResolutionRecord, ResolverStore, SIPAState } from './resolver_store.js';
import { record, seed } from './test_helpers.js';

/** Records publish calls instead of touching L2. `failNext` makes the next call reject, driving retry tests. */
class MockPublisher {
  readonly published: ResolutionRecord[] = [];
  failNext?: Error;

  publish(record: ResolutionRecord): Promise<Hex> {
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = undefined;
      return Promise.reject(err);
    }
    this.published.push(record);
    return Promise.resolve('0xfeed');
  }
}

const SIPA_A = '0x0000000000000000000000000000000000000001' as Address;
const SIPA_B = '0x0000000000000000000000000000000000000002' as Address;

describe('PublishWorker', () => {
  let store: ResolverStore;
  let publisher: MockPublisher;

  beforeEach(async () => {
    store = await ResolverStore.openEphemeral();
    publisher = new MockPublisher();
  });
  afterEach(async () => {
    await store.close();
  });

  // The worker only ever calls `publish`; cast the mock past the concrete publisher's private fields.
  const worker = () => new PublishWorker(store, publisher as unknown as ResolutionPublisher, 1000);

  it('publishes funded-unpublished records and marks them published with the tx hash', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    await worker().pollOnce();
    expect(publisher.published.map(r => r.sipa)).toEqual([SIPA_A]);
    const stored = (await store.getResolution(SIPA_A))!;
    expect(stored.sipaState).toBe(SIPAState.PUBLISHED);
    expect(stored.publishTxHash).toBe('0xfeed');
  });

  it('skips unfunded and already-published records', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.UNFUNDED }));
    await seed(store, record(SIPA_B, { sipaState: SIPAState.PUBLISHED }));
    await worker().pollOnce();
    expect(publisher.published).toHaveLength(0);
  });

  it('does not re-publish on a second poll (dedup)', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    await worker().pollOnce();
    await worker().pollOnce();
    expect(publisher.published).toHaveLength(1);
  });

  it('retries on the next poll after a failure', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    publisher.failNext = new Error('node down');

    await worker().pollOnce();
    expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.FUNDED);

    await worker().pollOnce();
    expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.PUBLISHED);
    expect(publisher.published).toHaveLength(1);
  });
});
