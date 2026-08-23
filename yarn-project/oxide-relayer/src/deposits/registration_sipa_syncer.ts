import { EthAddress } from '@aztec/aztec.js/addresses';
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { type EventCursor, getPublicEvents } from '@aztec/aztec.js/events';
import type { AztecNode } from '@aztec/aztec.js/node';
import { BlockNumber } from '@aztec/foundation/branded-types';
import { Buffer32 } from '@aztec/foundation/buffer';
import { type Logger, createLogger } from '@aztec/foundation/log';
import type { FunctionSelector } from '@aztec/stdlib/abi';
import type { TxHash } from '@aztec/stdlib/tx';

import { encodeRegistrationSweepPayload } from '@oxide/l1-contracts';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';

import { type Hex, keccak256 } from 'viem';

import { type KnownSIPA, type L2LogCursor, LogCursorSources, type StateStore } from '../state/types.js';
import {
  type BroadcastRegistrationSIPA,
  extractRegistrationBroadcasts,
  registrationSipaEventSelector,
} from './registration_broadcast.js';
import type { ResolverRegistryReader } from './resolver_registry.js';
import { predictSIPA } from './sipa.js';

export interface RegistrationSIPASyncerDeps {
  node: AztecNode;
  publicClient: Parameters<typeof predictSIPA>[0];
  store: StateStore;
  resolverReader: ResolverRegistryReader;
  registry: EthAddress;
  sipaBroadcaster: AztecAddress;
  /** Configured rollup version of the SIPABroadcaster deployment; the broadcast itself does not carry it. */
  rollupVersion: bigint;
  /** L2 network name keying the registration-broadcaster cursor. */
  networkName: string;
  logger?: Logger;
}

/**
 * Reads `RegistrationSIPA` public logs into the `KnownSIPA` table. Like the L1 operation syncer, the log is only a
 * signal: the sweep payload lives in the broadcast tx's public call arguments, which the node holds until the tx
 * finalizes, so the syncer scans through the *pending* L2 head and commits the cursor only to the proven tip. The
 * unproven window is re-scanned every poll; a broadcast already recovered is skipped before its tx is re-fetched
 * (mirroring the L1 operation syncer's known-tx guard), so the discovered count cannot inflate and the re-scan stays
 * idempotent on the SIPA address. A fresh store bootstraps at the proven tip: older payloads are pruned, so a
 * historical scan could only warn.
 */
export class RegistrationSIPASyncer {
  private readonly log: Logger;
  private selector?: FunctionSelector;

  constructor(private readonly deps: RegistrationSIPASyncerDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:registration-sipa-syncer');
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
        SIPABroadcasterContract.events.RegistrationSIPA,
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

  /** Fetch the broadcast tx and persist every registration SIPA it carries. */
  private async processTx(
    txHash: TxHash,
    l2BlockNumber: bigint,
    pools: Awaited<ReturnType<ResolverRegistryReader['inScopePools']>>,
  ): Promise<number> {
    const l2TxHash = txHash.toString();
    if (await this.deps.store.hasKnownSIPAsForL2Tx(this.deps.sipaBroadcaster, l2BlockNumber, l2TxHash)) {
      return 0;
    }
    const tx = await this.deps.node.getTxByHash(txHash);
    if (!tx) {
      this.log.warn('Broadcast tx no longer held by the node; registration payload is unrecoverable', {
        event: 'registration_tx_unavailable',
        l2TxHash,
        l2BlockNumber: l2BlockNumber.toString(),
      });
      return 0;
    }

    const broadcasts = extractRegistrationBroadcasts(tx, await this.eventSelector());
    if (broadcasts.length === 0) {
      this.log.warn('RegistrationSIPA log without decodable public call arguments', {
        event: 'registration_undecodable',
        l2TxHash,
        l2BlockNumber: l2BlockNumber.toString(),
      });
      return 0;
    }

    let discovered = 0;
    for (let index = 0; index < broadcasts.length; index++) {
      if (await this.persist(broadcasts[index], pools, l2BlockNumber, l2TxHash, index)) {
        discovered++;
      }
    }
    return discovered;
  }

  private async persist(
    broadcast: BroadcastRegistrationSIPA,
    pools: Awaited<ReturnType<ResolverRegistryReader['inScopePools']>>,
    l2BlockNumber: bigint,
    l2TxHash: string,
    index: number,
  ): Promise<boolean> {
    const { recipientCommitment, recoveryAddress, depositPool, depositFeeStore, resweepable, sweep } = broadcast;

    const match = pools.match(depositPool, depositFeeStore);
    if (!match.inScope) {
      this.log.debug('Registration broadcast out of resolver scope', {
        event: 'registration_broadcast_out_of_scope',
        depositPool: depositPool.toString().toLowerCase(),
        depositFeeStore: depositFeeStore.toString().toLowerCase(),
        l2Block: Number(l2BlockNumber),
        l2TxHash,
      });
      return false;
    }

    // The SIPA address commits to `registration`, so a swapped record lands at a different address the payer never
    // funded. The sweep re-checks `keccak256(registrationData) == registration`, so a wrong recompute only reverts.
    const registration = keccak256(sweep.registrationData) as Hex;
    const sipa = await predictSIPA(this.deps.publicClient, this.deps.registry, {
      recipientCommitment,
      recoveryAddress,
      rollupVersion: this.deps.rollupVersion,
      depositPool,
      depositFeeStore,
      resweepable,
      registration,
    });

    const known: KnownSIPA = {
      registry: this.deps.registry,
      sipaBroadcaster: this.deps.sipaBroadcaster,
      l2LogId: `${l2BlockNumber}:${l2TxHash}:${index}`,
      resolver: match.resolver === undefined ? undefined : EthAddress.fromString(match.resolver),
      recipientCommitment: Buffer32.fromString(recipientCommitment.toString()),
      recoveryAddress,
      rollupVersion: this.deps.rollupVersion,
      depositPool,
      depositFeeStore,
      resweepable,
      registration: Buffer32.fromString(registration),
      registrationPayload: Buffer.from(encodeRegistrationSweepPayload(sweep).slice(2), 'hex'),
      sipa,
    };
    await this.deps.store.upsertKnownSIPA(known);
    this.log.info('Discovered registration SIPA from L2 broadcast', {
      event: 'registration_sipa_discovered',
      sipa: sipa.toString().toLowerCase(),
      depositPool: depositPool.toString().toLowerCase(),
      depositFeeStore: depositFeeStore.toString().toLowerCase(),
      recoveryAddress: recoveryAddress.toString().toLowerCase(),
      resolver: match.resolver === undefined ? undefined : match.resolver.toLowerCase(),
      registration,
      resweepable,
      l2LogId: known.l2LogId,
    });
    return true;
  }

  private async eventSelector(): Promise<FunctionSelector> {
    this.selector ??= await registrationSipaEventSelector();
    return this.selector;
  }

  private cursorKey(): Pick<L2LogCursor, 'source' | 'networkName' | 'address'> {
    return {
      source: LogCursorSources.registrationBroadcaster,
      networkName: this.deps.networkName,
      address: this.deps.sipaBroadcaster,
    };
  }

  private async advanceCursor(blockNumber: bigint): Promise<void> {
    await this.deps.store.upsertL2Cursor({ ...this.cursorKey(), blockNumber, lastPolledAt: new Date() });
  }
}
