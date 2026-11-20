# zk.money v5 snapshot

The zk.money v5 network has stopped, and no v5 node runs any more. This directory holds the v5 chain data and the service that serves it, so that you can recover v5 funds in the zk.money wallet without anyone's node.

## Trust rule

The data is correct only if `verify --portal` passes against an L1 RPC that you chose yourself.

Each v5 portal contract on Ethereum stores the archive root of the block at which it froze. `verify` replays every block of the snapshot, checks each against its own header, and checks that the snapshot holds the block each portal froze at. A snapshot that passes is the chain that the portals froze.

With `world_state.tar.zst`, `verify` checks the bundled trees against the pinned block's header and does not replay the blocks. That takes minutes instead of hours. It trusts that whoever built the trees built them from these blocks. Run `recover.sh --replay`, or leave out `world_state.tar.zst`, to build the trees yourself. Do not trust a check that ran on an RPC, a machine or a portal list that somebody else chose for you.

`recover.sh` reads the portal addresses from `manifest.json`. Confirm that each one is a real zk.money v5 portal from a source you trust, or pass the addresses yourself with `--portal`.

`verify` runs inside the service, so its result is only as good as the service build. `SHA256SUMS` and the image ID in `manifest.json` catch a damaged download, not a changed bundle: whoever changes the image can change both. Get the bundle from a location that a source you trust names, or build the service from the bundled source as [below](#recover-without-the-bundled-image).

## Contents

| File | What it holds |
| --- | --- |
| `archiver.tar.zst` | The chain data. This is the part that `verify` checks. |
| `world_state.tar.zst` | The state trees at the pinned block. Optional: with it, `recover.sh` skips the replay. Without it, `verify` builds the trees from the chain data. |
| `manifest.json` | The L1 chain id, the rollup version, the pinned block and checkpoint, each portal with its freeze checkpoint and archive root, and the service commit and image ID. |
| `SHA256SUMS` | The SHA-256 hash of every other file. |
| `recover.sh` | Checks, verifies and serves the snapshot. |
| `snapshot-service-source.tar.zst` | The source of the snapshot service and the workspace packages it builds from, at the commit in `manifest.json`, with the generated files that its Dockerfile needs. |
| `snapshot-service-image.tar.zst` | The built service image (`docker save`). Its image ID is in `manifest.json`. |

## Recover with Docker

You need bash, `tar`, `zstd`, `curl`, `sha256sum` or `shasum`, Docker, and about 10 GB of free disk space.

1. Download every file of the bundle into one directory. `SHA256SUMS` lists every file except itself. You can leave out `world_state.tar.zst`. Run the steps below in that directory.
2. Get an Ethereum mainnet RPC URL that you trust, such as your own node or an account with an RPC provider.
3. Put the URL in `$L1_RPC_URL`. The script reads it only from the environment, so it does not go into your shell history as an argument:

   ```sh
   read -rs L1_RPC_URL && export L1_RPC_URL
   ```

4. Run the script:

   ```sh
   bash recover.sh --dir ~/zkmoney-v5-snapshot
   ```

The script checks `SHA256SUMS`, loads the image and checks its ID against the manifest, and unpacks the chain data into `--dir`. Then it runs `verify` against your RPC and each portal. If `world_state.tar.zst` is in the directory, `verify` checks those trees and takes minutes. Otherwise it replays every block, which took 2 h 43 min for mainnet v5 on a 16-thread machine. Pass `--replay` to replay even when the trees are there. If `verify` fails, the script stops and does not serve.

When `verify` passes, the script serves the snapshot on `http://127.0.0.1:8080` and prints that URL. Use the zk.money desktop app: open Settings, then Endpoints, and paste the URL into "Old network node URL". A browser blocks zk.money from reaching `127.0.0.1` until you turn off its local network access check, for example Chrome's "Local network access" flags. Keep the script running while you recover. Press Ctrl-C to stop it. Use `--port` to serve on another port.

## Recover without the bundled image

If you do not want to run an image that somebody else built, build the service from the source in this bundle:

```sh
mkdir src && zstd -dc snapshot-service-source.tar.zst | tar -C src -xf -
cd src/oxide-*
```

Then do one of these:

- Build the image, and load it in place of the bundled one: `docker build -f yarn-project/snapshot-service/Dockerfile -t my-snapshot-service .`. Run the steps of `recover.sh` by hand with that image, or follow the next item.
- Build it with Node 24 and Yarn 4, as the Dockerfile does:

  ```sh
  cd yarn-project
  corepack enable
  yarn install --immutable
  yarn workspace @oxide/oxide-lib build
  yarn workspace @oxide/l1-contracts build:release
  yarn workspace @oxide/refund-proof build
  (cd noir-contracts.js && ../node_modules/.bin/tsc -p tsconfig.json)
  yarn workspace @oxide/oxide-client build
  yarn workspace @oxide/snapshot-service build
  ```

  Then run `recover.sh` with that build: `bash recover.sh --dir ~/zkmoney-v5-snapshot --node <src>/oxide-<commit>/yarn-project/snapshot-service/dest/bin/snapshot-service.js`.

The source holds generated L1 contract ABIs and circuit files. To regenerate them yourself, check out the commit in `manifest.json` from a copy of the oxide repository and run `./bootstrap.sh`.

## Publish a copy

Publish the whole directory, `recover.sh` included, at one location. Share that location, not single files.
