import { address, bytes32, record, requireValue, stringField } from '../lib/commands.js';
import { environmentChain, requireChain } from '../lib/environment.js';
import { parseCatalogRef } from '../lib/s3_catalog_store.js';
import { type UnitRecord, type UnitSpec } from '../lib/unit_record.js';

type Json = Record<string, unknown>;
export type ChannelBody = Json & {
  executor: Json & { address: string; codeHash: string };
  broadcaster: Json & { address: string; classId: string };
};
export type ChannelReceipt = UnitRecord<ChannelBody>;

// A channel serves its environment's chain, not a bridge: neither contract knows about one, so every
// bridge on the chain can use the same pair. Its anchor is the two contracts.
export const channelUnit: UnitSpec<ChannelBody> = {
  kind: 'channel',
  stages: ['verified'],
  anchoredBy: [],
  fixed: body => ({
    executor: { address: body.executor.address, codeHash: body.executor.codeHash },
    broadcaster: { address: body.broadcaster.address, classId: body.broadcaster.classId },
  }),
  // A rerun that reuses both contracts publishes nothing.
  facts: body => channelUnit.fixed(body),
  parseBody: (r, { environment }) => {
    requireChain(environmentChain(environment), r, 'channel is on another chain');
    const executor = record(r.executor, 'executor');
    const broadcaster = record(r.broadcaster, 'broadcaster');
    requireValue(broadcaster.verifiedAt === 'checkpointed', 'Broadcaster is not checkpointed');
    parseCatalogRef(broadcaster.artifact, environment, 'artifacts/contracts/l2-broadcaster/');
    return {
      ...r,
      executor: {
        ...executor,
        address: stringField(executor.address, 'executor address', address),
        codeHash: stringField(executor.codeHash, 'executor code hash', bytes32),
      },
      broadcaster: {
        ...broadcaster,
        address: stringField(broadcaster.address, 'Broadcaster address', bytes32),
        classId: stringField(broadcaster.classId, 'Broadcaster class ID', bytes32),
      },
    };
  },
};
