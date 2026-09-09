import { EthAddress } from '@aztec/aztec.js/addresses';
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { type EventCursor, getPublicEvents } from '@aztec/aztec.js/events';
import type { AztecNode } from '@aztec/aztec.js/node';
import { BlockNumber } from '@aztec/foundation/branded-types';
import { Buffer32 } from '@aztec/foundation/buffer';
import { type Logger, createLogger } from '@aztec/foundation/log';
import type { FunctionSelector } from '@aztec/stdlib/abi';
import type { TxHash } from '@aztec/stdlib/tx';

import { encodeIntentPayload } from '@oxide/l1-contracts';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';

import { type Hex, keccak256 } from 'viem';

import { type KnownSIPA, type L2LogCursor, LogCursorSources, type StateStore } from '../state/types.js';
import type { ResolverPoolSet, ResolverRegistryReader } from './resolver_registry.js';
import { predictSIPA } from './sipa.js';
import { type BroadcastSIPA, extractSipaBroadcasts, sipaBroadcastEventSelector } from './sipa_broadcast.js';

export interface SIPASyncerDeps {
  node: AztecNode;
  publicClient: Parameters<typeof predictSIPA>[0];
  store: StateStore;
  resolverReader: ResolverRegistryReader;
  registry: EthAddress;
  /** SIPAFactory the SIPA create2 addresses are derived against. */
  sipaFactory: EthAddress;
  sipaBroadcaster: AztecAddress;
  blessedSIPAImplementations: EthAddress[];
  /** Configured rollup version of the SIPABroadcaster deployment; the broadcast itself does not carry it. */
  rollupVersion: bigint;
  /** L2 network name keying the SIPABroadcaster cursor. */
  networkName: string;
  logger?: Logger;
}

/** L1 produces at most one block per slot, which bounds how many blocks separate two L1 timestamps. */
const L1_SLOT_SECONDS = 12n;

/**
 * The highest L1 block that cannot postdate `l2Timestamp`, read from the L1 tip. L1 produces at most one block per
 * slot, so the true block at that time is never below this estimate, and an estimate that is too low only widens the
 * range the funder screen reads.
 */
export function broadcastAnchorL1Block(tip: { number: bigint; timestamp: bigint }, l2Timestamp: bigint): bigint {
  if (l2Timestamp >= tip.timestamp) {
    return tip.number;
  }
  const slots = (tip.timestamp - l2Timestamp + L1_SLOT_SECONDS - 1n) / L1_SLOT_SECONDS;
  return slots >= tip.number ? 0n : tip.number - slots;
}

/**
 * Reads `SIPABroadcast` public logs into the `KnownSIPA` table. Intent-agnostic: the log is only a signal, the intent
 * payload lives in the broadcast tx's public call arguments, which the node holds until the tx finalizes, so the syncer
 * scans through the *pending* L2 head and commits the cursor only to the proven tip. The unproven window is re-scanned
 * every poll, which is idempotent because `KnownSIPA` is keyed by the SIPA address. A re-sight is not a discovery:
 * `runOnce` counts and logs only the first sight of each SIPA. A fresh store bootstraps at the proven tip: older
 * payloads are pruned, so a historical scan could only warn.
 */
export class SIPASyncer {
  private readonly log: Logger;
  private selector?: FunctionSelector;

  constructor(private readonly deps: SIPASyncerDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:sipa-syncer');
  }

  async runOnce(): Promise<number> {
    const head = await this.deps.node.getBlockNumber();
    const provenBlock = await this.deps.node.getBlockNumber('proven');
    const cursor = await this.deps.store.getL2Cursor(this.cursorKey());
    const lastProcessed = cursor ? Number(cursor.blockNumber) : Math.min(provenBlock, head);
    const fromBlock = Math.max(lastProcessed + 1, 1);

    if (head < fromBlock) {
      await this.advanceCursor(BigInt(lastProcessed));
      return 0;
    }

    const pools = await this.deps.resolverReader.inScopePools();
    let discovered = 0;
    const processedTxs = new Set<string>();
    let afterEvent: EventCursor | undefined;
    do {
      const { events, nextCursor } = await getPublicEvents(
        this.deps.node,
        SIPABroadcasterContract.events.SIPABroadcast,
        {
          contractAddress: this.deps.sipaBroadcaster,
          fromBlock: BlockNumber(fromBlock),
          toBlock: BlockNumber(head + 1),
          afterEvent,
        },
      );
      for (const event of events) {
        const txHash = event.metadata.txHash;
        if (!txHash || processedTxs.has(txHash.toString())) {
          continue;
        }
        processedTxs.add(txHash.toString());
        discovered += await this.processTx(txHash, BigInt(event.metadata.l2BlockNumber), pools);
      }
      afterEvent = nextCursor;
    } while (afterEvent);

    // Clamp to head: `provenBlock` is fetched after `head` and can overtake it (chain progressed between the two
    // calls, or a load balancer routed them to differently-synced nodes). Events were only read through `head`, so
    // committing past it would permanently skip the blocks in between.
    await this.advanceCursor(BigInt(Math.min(provenBlock, head)));
    return discovered;
  }

  /** Fetch the broadcast tx and persist every SIPA it carries. */
  private async processTx(txHash: TxHash, l2BlockNumber: bigint, pools: ResolverPoolSet): Promise<number> {
    const l2TxHash = txHash.toString();
    const tx = await this.deps.node.getTxByHash(txHash);
    if (!tx) {
      this.log.warn('Broadcast tx no longer held by the node; intent payload is unrecoverable', {
        event: 'sipa_tx_unavailable',
        l2TxHash,
        l2BlockNumber: l2BlockNumber.toString(),
      });
      return 0;
    }

    const broadcasts = extractSipaBroadcasts(tx, await this.eventSelector());
    if (broadcasts.length === 0) {
      this.log.warn('SIPABroadcast log without decodable public call arguments', {
        event: 'sipa_undecodable',
        l2TxHash,
        l2BlockNumber: l2BlockNumber.toString(),
      });
      return 0;
    }

    // The anchor of the funder screen: the screen reads L1 from `lookbackBlocks` below this block. It comes from the
    // broadcast, not from the observation, so a relayer outage cannot shorten the range. A later observation never
    // replaces it. A failed read throws, which leaves the L2 cursor where it is so the next poll reads the event again.
    const [blockData, tip] = await Promise.all([
      this.deps.node.getBlockData(BlockNumber(Number(l2BlockNumber))),
      this.deps.publicClient.getBlock({ blockTag: 'latest' }),
    ]);
    if (!blockData) {
      throw new Error(`no L2 block data for block ${l2BlockNumber}; cannot anchor the funder screen for ${l2TxHash}`);
    }
    const broadcastL1Block = broadcastAnchorL1Block(
      { number: tip.number, timestamp: tip.timestamp },
      blockData.header.globalVariables.timestamp,
    );

    let discovered = 0;
    for (let index = 0; index < broadcasts.length; index++) {
      if (await this.persist(broadcasts[index], pools, l2BlockNumber, l2TxHash, index, broadcastL1Block)) {
        discovered++;
      }
    }
    return discovered;
  }

  private async persist(
    broadcast: BroadcastSIPA,
    pools: ResolverPoolSet,
    l2BlockNumber: bigint,
    l2TxHash: string,
    index: number,
    broadcastL1Block: bigint,
  ): Promise<boolean> {
    const { implementation, recoveryAddress, depositPool, resweepable, intentData, proofs } = broadcast;

    // The sweep runs the implementation's code, so an unblessed one can take the funds without paying the relayer.
    if (!this.deps.blessedSIPAImplementations.some(blessed => blessed.equals(implementation))) {
      this.log.warn('SIPA broadcast names an unblessed implementation; skipping', {
        event: 'sipa_broadcast_unblessed_implementation',
        implementation: implementation.toString().toLowerCase(),
        l2Block: Number(l2BlockNumber),
        l2TxHash,
      });
      return false;
    }

    const match = pools.match(depositPool);
    if (!match.inScope) {
      this.log.debug('SIPA broadcast out of resolver scope', {
        event: 'sipa_broadcast_out_of_scope',
        depositPool: depositPool.toString().toLowerCase(),
        l2Block: Number(l2BlockNumber),
        l2TxHash,
      });
      return false;
    }

    // The SIPA address commits to `intentHash`, so a swapped intent lands at a different address the payer never
    // funded. The sweep re-checks `keccak256(intentData) == intentHash`, so a wrong recompute only reverts. The
    // broadcast's pool scopes which SIPAs this relayer serves; it does not reach the address, because a SIPA reads
    // it from its implementation rather than carrying it.
    const intentHash = keccak256(intentData) as Hex;
    const sipa = await predictSIPA(this.deps.publicClient, this.deps.sipaFactory, {
      implementation,
      intentHash: Buffer32.fromString(intentHash),
      recoveryAddress,
      rollupVersion: this.deps.rollupVersion,
      resweepable,
    });

    const known: KnownSIPA = {
      registry: this.deps.registry,
      sipaBroadcaster: this.deps.sipaBroadcaster,
      l2LogId: `${l2BlockNumber}:${l2TxHash}:${index}`,
      resolver: match.resolver === undefined ? undefined : EthAddress.fromString(match.resolver),
      implementation,
      intentHash: Buffer32.fromString(intentHash),
      intentPayload: Buffer.from(encodeIntentPayload(intentData, proofs).slice(2), 'hex'),
      recoveryAddress,
      rollupVersion: this.deps.rollupVersion,
      depositPool,
      resweepable,
      sipa,
      broadcastL1Block,
    };
    // The unproven window is re-scanned every poll, so the same broadcast arrives here many times. Only the first
    // sight is a discovery: a re-sight writes the same row again and tells an operator nothing.
    const firstSight = (await this.deps.store.getKnownSIPA(sipa)) === undefined;
    await this.deps.store.upsertKnownSIPA(known);
    const fields = {
      event: 'sipa_discovered',
      sipa: sipa.toString().toLowerCase(),
      implementation: implementation.toString().toLowerCase(),
      depositPool: depositPool.toString().toLowerCase(),
      recoveryAddress: recoveryAddress.toString().toLowerCase(),
      resolver: match.resolver === undefined ? undefined : match.resolver.toLowerCase(),
      intentHash,
      resweepable,
      l1Block: Number(broadcastL1Block),
      l2LogId: known.l2LogId,
    };
    if (!firstSight) {
      this.log.debug('Re-read a known SIPA from the unproven window', fields);
      return false;
    }
    this.log.info('Discovered SIPA from L2 broadcast', fields);
    return true;
  }

  private async eventSelector(): Promise<FunctionSelector> {
    this.selector ??= await sipaBroadcastEventSelector();
    return this.selector;
  }

  private cursorKey(): Pick<L2LogCursor, 'source' | 'networkName' | 'address'> {
    return {
      source: LogCursorSources.sipaBroadcaster,
      networkName: this.deps.networkName,
      address: this.deps.sipaBroadcaster,
    };
  }

  private async advanceCursor(blockNumber: bigint): Promise<void> {
    await this.deps.store.upsertL2Cursor({ ...this.cursorKey(), blockNumber, lastPolledAt: new Date() });
  }
}
