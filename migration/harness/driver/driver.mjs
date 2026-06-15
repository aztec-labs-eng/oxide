// Chain driver for a cheat-friendly L1 (anvil) running standalone `aztec start` sequencers.
//
// Why this exists: the sequencer's publisher submits each propose tx `ethereumSlotDuration` seconds
// BEFORE its target L2 slot begins (so on real Ethereum it is sitting in the mempool ready for the
// first L1 block of that slot). The rollup's propose requires header.slot == getCurrentSlot(), which
// is derived from the L1 block timestamp at execution. On anvil there is no natural mempool latency,
// so the propose must be mined with an L1 timestamp inside its target slot.
//
// This driver is the SOLE block producer (anvil automine + interval mining off). Each tick it mines
// one block with the timestamp held `leadSec` (= ethereumSlotDuration) ahead of wall clock. A propose
// submitted at wall == slotStart - ethereumSlotDuration is therefore mined at timestamp ~slotStart,
// inside its target slot, and the header slot check passes.
//
// On every configured rollup it also (a) marks pending checkpoints proven (the markAsProven cheat the
// AnvilTestWatcher runs in local-network) so the pending chain finalizes instead of being pruned past
// the proof window, and (b) populates the L1 Outbox epoch-root slot for each completed epoch
// (insertOutbox), so L2->L1 messages (oxide withdrawals, refunds) can be consumed on L1. Without (b)
// the Outbox has no root and `Outbox.consume` reverts — markAsProven alone is enough for account
// smokes but not for any L2->L1 message.
//
// Outbox recipe: the node exposes `getL2ToL1Messages(epoch)` as the `Fr[][][][]` (checkpoint -> block
// -> tx -> messages) shape `computeEpochOutHash` consumes, so the epoch out hash is computed directly
// from the node — no archiver / L2BlockSource / EpochMonitor needed. An epoch is settled once the
// chain has advanced past it (current epoch > E), at which point it can take no further checkpoints.
// insertOutbox is idempotent (a fixed per-epoch storage slot), so a re-settle with the same messages
// is a no-op write.
//
// A single driver serves multiple rollups (v4 + v5) because two "sole miner" drivers would fight over
// anvil's block production: the time-warp is shared, and the per-rollup cheats are applied in turn.
// The v4 (4.3.0) and v5 (20260528) rollups share an identical cheat-code storage layout
// (RollupContract.stfStorageSlot; 1-arg outbox epoch-root slot), so one toolchain drives both.
import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { EthCheatCodes, RollupCheatCodes } from '@aztec/ethereum/test';
import { EthAddress } from '@aztec/foundation/eth-address';
import { computeEpochOutHash } from '@aztec/stdlib/messaging';

const rpc = process.env.L1_RPC_URL ?? 'http://localhost:8545';

// ROLLUP_ADDRESSES is a comma-separated list of rollup addresses. NODE_URLS is an optional parallel
// list of node RPC URLs (one per rollup); a rollup without a node URL is proven but its Outbox is not
// populated (markAsProven-only, as before).
const addrs = (process.env.ROLLUP_ADDRESSES ?? process.env.ROLLUP_ADDRESS ?? '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
const nodeUrls = (process.env.NODE_URLS ?? '')
  .split(',')
  .map(s => s.trim());
const leadSec = Number(process.env.LEAD_SEC ?? 12); // = ethereumSlotDuration
const tickMs = Number(process.env.TICK_MS ?? 300);
if (addrs.length === 0) {
  console.error('[driver] ROLLUP_ADDRESSES (or ROLLUP_ADDRESS) env required');
  process.exit(1);
}

const cc = new EthCheatCodes([rpc]);
const rollups = addrs.map((a, i) => ({
  addr: a,
  cheats: new RollupCheatCodes(cc, { rollupAddress: EthAddress.fromString(a) }),
  node: nodeUrls[i] ? createAztecNodeClient(nodeUrls[i]) : undefined,
  nodeUrl: nodeUrls[i] || undefined,
  lastProven: -1n,
  lastSettledEpoch: -1n, // highest finalized epoch whose Outbox we have populated
  loggedRoots: new Map(), // epoch -> last root logged, so re-settling the current epoch logs only on change
}));

// Become the sole block producer so we control exactly when (and at what timestamp) txs are mined.
await cc.setAutomine(false, { silent: true });
await cc.setIntervalMining(0, { silent: true });

// Populate the L1 Outbox epoch-root slot for every epoch up to and including the current one. Past
// epochs are settled once (they can take no further messages); the current epoch is re-settled every
// tick because it can still accrue L2->L1 messages until it closes — this is what lets a withdrawal
// whose burn landed in the current epoch finalize on L1 without waiting for the epoch to end. The
// node's getL2ToL1Messages(epoch) returns the message set for any epoch with produced blocks.
// Idempotent: insertOutbox writes a fixed per-epoch slot, so re-settling the same messages is a no-op.
async function settleOutbox(r) {
  if (!r.node) {
    return;
  }
  const currentEpoch = BigInt(await r.cheats.getEpoch());
  for (let epoch = r.lastSettledEpoch + 1n; epoch <= currentEpoch; epoch++) {
    const messages = await r.node.getL2ToL1Messages(Number(epoch));
    const outHash = computeEpochOutHash(messages);
    if (!outHash.isZero()) {
      await r.cheats.insertOutbox(Number(epoch), outHash.toBigInt());
      const root = outHash.toString();
      if (r.loggedRoots.get(Number(epoch)) !== root) {
        console.log(`[driver] ${r.addr} outbox <- epoch ${epoch} (root ${root})`);
        r.loggedRoots.set(Number(epoch), root);
      }
    }
    // Past epochs are final once the chain has moved on; keep re-settling the current epoch so any
    // message added to it later lands in the Outbox.
    if (epoch < currentEpoch) {
      r.lastSettledEpoch = epoch;
    }
  }
}

console.log(`[driver] sole miner, L1 held ${leadSec}s ahead of wall, tick ${tickMs}ms, rollups: ${addrs.join(', ')}`);
for (const r of rollups) {
  console.log(`[driver] ${r.addr} outbox=${r.nodeUrl ?? 'OFF (markAsProven only)'}`);
}
for (;;) {
  try {
    const cur = await cc.lastBlockTimestamp();
    const target = Math.floor(Date.now() / 1000) + leadSec;
    if (target > cur) {
      await cc.setNextBlockTimestamp(target);
      await cc.mine();
    }
    for (const r of rollups) {
      try {
        const { pending, proven } = await r.cheats.getTips();
        if (pending > proven) {
          await r.cheats.markAsProven();
          if (pending !== r.lastProven) {
            console.log(`[driver] ${r.addr} proven -> ${pending}`);
            r.lastProven = pending;
          }
        }
        await settleOutbox(r);
      } catch (e) {
        const msg = e?.message ?? String(e);
        // ECONNREFUSED is expected while a rollup's node is still booting (or before it is started):
        // the driver keeps proving from L1 and settles that rollup's Outbox once its node answers.
        if (!/already proven|NoRollups|Registry__|ECONNREFUSED/i.test(msg)) console.error(`[driver] ${r.addr}`, msg);
      }
    }
  } catch (e) {
    console.error('[driver]', e?.message ?? e);
  }
  await new Promise(r => setTimeout(r, tickMs));
}
