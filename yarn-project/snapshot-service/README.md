# Snapshot service

A snapshot keeps the oxide recovery flows working after the rollup has stopped. It captures the L2 chain at one block into a directory on your machine, and serves that directory over the aztec node's own JSON-RPC protocol. To every recovery tool, a snapshot url works exactly like a node url.

You need one when the portal is frozen, or headed there: recovery reads block data and world-state witnesses at the frozen block, and nobody will keep an archival node of a dead rollup running for as long as users have funds to recover.

## Capture

Run this while an archival node is still reachable, after every source portal has frozen:

```sh
snapshot-service capture --node-url https://node.example --l1-rpc https://eth.example --data-dir ./snapshot
```

The capture pins itself at the node's proven tip. Pass `--pinned-block <n>` to pin at another block.

Pin at or after the latest portal freeze. Portals freeze at different checkpoints, and a refund from a portal reads every tree at that portal's own freeze checkpoint, so one snapshot serves all portals only when it holds each freeze checkpoint. The rollup can keep proving after a freeze, so the proven tip can be past every freeze. A later pin is sound.

If the node is behind a gateway that needs an API key, set `$AZTEC_NODE_API_KEY`. The capture takes no command-line option for the key, so it never shows in argv or shell history. The capture sends the key as an `x-api-key` header, and only over https or to a loopback node.

A capture is safe to interrupt. Rerun the same command and it continues where it stopped; a directory that was already complete stays servable throughout a rerun. Rerunning with a higher pin extends the capture. A lower pin is refused.

### Capture from a pruned node

By default, the capture reads the nullifier and public data trees at block 0 to find the genesis prefill. A pruned node cannot serve those reads. The node archiver keeps every block, so the prefill is the only part of a capture that needs an archival node.

To capture from a pruned node, build the prefill from the network's genesis config:

```sh
snapshot-service capture --node-url https://node.example --l1-rpc https://eth.example --data-dir ./snapshot --genesis-from-config
```

The prefill holds the genesis timestamp from the block-0 header. Mainnet and testnet prefund no accounts, so this is their full prefill. If the network prefunded accounts with fee juice at genesis, also pass `--prefunded-account <address>` for each account.

The capture rebuilds the genesis archive root from the prefill. If that root is not the archive root of the node's block 0, the capture stops. This means that the network prefunded something that the prefill does not hold. Add the missing accounts, or capture from an archival node without `--genesis-from-config`.

## Serve

```sh
snapshot-service serve --data-dir ./snapshot --host 0.0.0.0 --port 8080
```

The first serve of a fresh capture builds the world-state trees, which takes one pass over every block; it resumes where it stopped if interrupted. Later serves reuse the trees and start immediately.

Point recovery tools at the printed url as if it were a node. From code, use the browser-safe client:

```ts
import { createSnapshotClient } from '@oxide/snapshot-service/snapshot_service.js';

const node = createSnapshotClient('http://snapshot.example:8080');
```

## Use a snapshot with a v5 wallet

The service supports the read API that a v5 PXE needs to recover private state. It serves chain tips, contract classes and instances, public storage, tagged logs, and membership witnesses. It does not execute simulations or accept transactions.

Capture with the wallet-compatible release before you stop the source node. A capture indexes contract publication and upgrade logs through the archiver. Existing captures without contract indexes still serve their original recovery reads. For wallet recovery, capture into an empty directory while the archival node remains available.

Point the retired deployment's node URL at the snapshot server. Keep the retired resolver's L2 sender in deployment configuration when the shared L1 operator record changes. The snapshot contains L2 history, not a historical copy of the L1 operator registry. The wallet supplies its own keys, finds tagged logs, and decodes SIPA events.

## Share or download a snapshot

A snapshot directory is self-contained: tar it, host it, copy it anywhere. Before you serve one that somebody else captured, check it:

```sh
snapshot-service verify --data-dir ./snapshot
```

`verify` replays every block into scratch trees and checks each against its own header, then reads every block's private logs back. It exits 1 when the snapshot does not verify, and leaves the snapshot as it was. When the snapshot verifies, `verify` installs the trees it built as the snapshot's `world_state`, so `serve` starts at once on trees that you built yourself. If `--scratch-dir` is on another filesystem, `verify` cannot move the trees, and `serve` builds them again. Do not run `verify` on a directory that a running `serve` uses.

A snapshot that verifies is self-consistent, not necessarily the real chain: a fabricated chain verifies too. To check it against L1, pass every source portal:

```sh
snapshot-service verify --data-dir ./snapshot --l1-rpc https://eth.example --portal 0xPortalA --portal 0xPortalB
```

For each portal, `verify` checks that the portal is frozen, that its `$freezeCheckpointNumber` is at or below the snapshot's pinned checkpoint, and that the snapshot holds a block of that checkpoint whose archive root is the portal's `$freezeArchive`. The replay checks that block's archive, so a forged checkpoint record cannot pass. `--use-snapshot-trees` checks the snapshot's own trees against the pinned block's header and does not replay. It trusts the block records and the trees that the snapshot holds, so it does not catch a forged block record. It logs each portal's checkpoint and root, and fails on the first portal that does not match.

## Publish a snapshot for outside recovery

The oxide repository is private, so a snapshot for people outside Aztec must carry the service too. `bundle/bundle.sh` writes one directory that holds the chain data, the service source and image, and a `recover.sh` that verifies and serves it. Publish the whole directory.

Run it from a clean, bootstrapped checkout of the `v5-pinned` commit to publish, with Docker:

```sh
L1_RPC_URL=https://eth.example yarn-project/snapshot-service/bundle/bundle.sh --data-dir ./snapshot --out ./bundle \
  --portal 0xPortalA --portal 0xPortalB
```

The script builds the image from the source tarball it writes. Then the image runs `manifest`, which checks every portal's freeze against the snapshot as `verify --portal` does, and writes `manifest.json`. If the L1 RPC is another chain or a portal does not match, the script stops. `recover.sh` serves the bundled trees after `verify --use-snapshot-trees` checks them, so recipients start in about a minute. `--no-world-state` leaves out the trees. Then `recover.sh` replays every block, which takes hours. [bundle/README.md](bundle/README.md) is the recipient's guide, and the script copies it into the bundle.

### Published copy

The v5 bundle is stored permanently on Arweave. Aztec cannot remove it.

- **Path manifest:** `JQytSdGc_AuFG79DJtA80tJIkLkQHbNJPJW-3apTQfE`
- **Built from:** oxide `0d7a82466` on `v5-pinned`, with the state trees
- **Size:** 8 files, 2.7 GB

Any Arweave gateway serves each file at `https://<gateway>/JQytSdGc_AuFG79DJtA80tJIkLkQHbNJPJW-3apTQfE/<file>`. For example, `https://arweave.ar.io/JQytSdGc_AuFG79DJtA80tJIkLkQHbNJPJW-3apTQfE/README.md` serves the recipient's guide. Gateways index and cache unevenly. On 2026-11-30, arweave.net returned 404 for the four large files. If a gateway returns 404, try another gateway, or fetch the file by its own ID:

| File | Arweave ID |
| --- | --- |
| `README.md` | `uTHH1Ks9dL7rlkHY2YH2MiXg001m4TsYq479EYnScqQ` |
| `SHA256SUMS` | `FCk1bCrVsEc5d-Pjwix9F5IkX0s38GRHlKLLhw2Kcy8` |
| `manifest.json` | `WIKWGbnzOCvWet5i6fES6BhpeuNHGx2N8sCnu-N8fGw` |
| `recover.sh` | `27vZU3wPmIDevVhjcsKFX1tKr4iyPbihe-_qXLkAnj8` |
| `archiver.tar.zst` | `OVaMx48Zs6yDyI6pWHlvJsHapy1AagQ4pWeACEGbvSQ` |
| `world_state.tar.zst` | `iOEAQRGzyI7XNHBeUdX7T-fjpJq-dq0rsKUZMHpkaso` |
| `snapshot-service-image.tar.zst` | `h-C3XJOB5BlnOGwT4yPOKj2oSF-hknnKq_yWvminKNo` |
| `snapshot-service-source.tar.zst` | `6-UHjr1QzDRAKgiRq03FjnnWGYjSI8w--dB23k_F0f8` |

Download every file into one directory and run `sha256sum -c SHA256SUMS` before `recover.sh`. Every line must print `OK`.

## Options and environment

`--node-url`, `--l1-rpc`, `--data-dir`, `--host` and `--port` also read `$AZTEC_NODE_URL`, `$L1_RPC_URL`, `$SNAPSHOT_DATA_DIR`, `$SNAPSHOT_HOST` and `$SNAPSHOT_PORT`. Run `snapshot-service --help` for the rest.

## Versions

A snapshot is written in aztec's own on-disk formats, so **it is version-locked to the release that captured it**. The release is stamped inside the snapshot, and every version error names it.

- **To capture** a chain, use the snapshot-service build whose `@aztec` stack matches the deployed rollup — the oxide release that operated that chain.
- **To serve or verify** a snapshot, use the release that captured it.

One exception is handled automatically: when only the world-state format moved between releases, `serve` rebuilds the trees from the captured blocks and carries on.

## Troubleshooting

| You see | It means | What to do |
| --- | --- | --- |
| `Snapshot was captured against aztec <x> ... Recapture from an archival node.` | The captured data is in another release's format, which this build cannot read. | Serve with the release named in the message. If it is gone and an archival node still exists, recapture with the current release. |
| `Snapshot capture did not finish. Rerun capture to continue it.` | A capture was interrupted before it completed. | Rerun the same `capture` command; it continues where it stopped. |
| `Node did not serve the nullifier ...` or `... the public data slot ... at block 0.` | The node prunes history, so it cannot serve the block-0 reads that find the genesis prefill. | Add `--genesis-from-config` (see [Capture from a pruned node](#capture-from-a-pruned-node)). |
| `Node did not serve ... A snapshot needs an archival node.` | The node does not hold every block from block 1. | Capture from a node that holds every block. |
| `The supplied genesis prefill builds archive root <x>, but the node's block 0 has archive root <y>.` | The network prefunded accounts or public data at genesis that `--genesis-from-config` did not include. | Pass `--prefunded-account` for each prefunded account, or capture from an archival node without `--genesis-from-config`. |
| The L1 log scan fails or stalls. | Public L1 RPCs cap how many blocks one log query may span, and some prune old logs entirely. | Use an L1 RPC with full history. `--from-l1-block <n>` skips the L1 blocks that predate the rollup. |
| `capture` warns: `The L1 Outbox holds no root covering checkpoint <n>, the last of epoch <e> ...` | The freeze landed part way through an epoch, so L1 never proved its tail. L2-to-L1 withdrawal witnesses for those last checkpoints cannot be built — the L1 Outbox would not accept them either. | Nothing; the rest of the snapshot is sound. Recover the affected funds through the frozen-notes path instead. |
| `These trees were built from a different capture.` | The `world_state/` directory belongs to another snapshot. | Delete `world_state/` inside the data directory; `serve` rebuilds it from the captured blocks. |
| `Snapshot at <dir> did NOT verify: ...` | The data does not reproduce its own headers or logs: the artifact is corrupt or tampered with. | Download it again, or recapture. Do not serve it. |
| `Portal <address> is not frozen ...` | The portal has no freeze to check against. | Wait for the freeze, then verify again. |
| `Portal <address> froze at checkpoint <n>, after the snapshot's pinned checkpoint <m>.` | The snapshot was pinned before this portal froze, so it cannot serve this portal's refunds. | Recapture with a pin at or after the latest portal freeze. |
| `Portal <address> froze at checkpoint <n> with archive <x>, but the snapshot holds no block of that checkpoint with that archive.` | The snapshot is not the chain this portal froze. | Do not serve it. Capture your own from an archival node. |
| `verify` runs out of disk space. | The scratch trees are as large as the snapshot's own, and they default to a sibling of the data directory. | Point `--scratch-dir` at a larger disk. |

## Trust model

Treat a snapshot service like any RPC provider: a convenience, not an authority.

**What a snapshot cannot do: forge data that gets checked against L1.** Each portal stores its frozen archive root, and the Outbox stores the per-epoch message roots. The recovery flows prove every witness against one of those two roots, so a snapshot that serves a wrong witness is caught and the refund fails safely.

**What a snapshot can do: hide things, and lie about things nothing anchors.** It can leave out a private log or a tx, and you cannot tell that silence from a chain where those never happened. It can serve an invented chain whose blocks, trees and logs all agree with each other. And it reports a tx mined after its pin as DROPPED, as if the tx never existed.

**What to do about it.** When it matters, do not take a snapshot url on faith: capture your own from an archival node, or take the snapshot directory itself, and run `verify` on it with `--l1-rpc` and every source portal.

## From code

Everything the CLI does is exported per module: `captureSnapshot` (`capture.ts`), `SnapshotReader.open` (`snapshot_reader.ts`), `startSnapshotServer` (`snapshot_server.ts`) and `verifySnapshot` (`verify.ts`). All of those are node-only. The one browser-safe module is `snapshot_service.ts`, which holds the `SnapshotService` type and `createSnapshotClient(url)`.

`getCurrentMinFees` returns the pinned block’s fees for local wallet simulation. A snapshot cannot accept transactions.
