#!/usr/bin/env bash
# Checks this bundle, checks its snapshot against L1 through an RPC you choose, and serves it to the zk.money wallet.
# README.md beside this script explains each step.
set -euo pipefail

usage() {
  cat >&2 <<EOF
Usage: L1_RPC_URL=<your own L1 RPC> $0 [--dir <dir>] [--port <port>] [--node <snapshot-service.js>]
                                     [--portal <address>...]

  --dir     where to unpack and serve the snapshot (default: ./zkmoney-snapshot)
  --port    local port to serve on (default: 8080)
  --node    run this snapshot-service build with Node instead of the bundled Docker image
  --portal  check this portal instead of the manifest's portals; repeat for each portal
EOF
  exit 2
}

die() {
  echo "recover: $*" >&2
  exit 1
}

dir=./zkmoney-snapshot
port=8080
node_bin=
portals=()
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) dir="${2:?}"; shift 2 ;;
    --port) port="${2:?}"; shift 2 ;;
    --node) node_bin="${2:?}"; shift 2 ;;
    --portal) portals+=("${2:?}"); shift 2 ;;
    *) usage ;;
  esac
done
[ -n "${L1_RPC_URL:-}" ] || die "set \$L1_RPC_URL to an Ethereum mainnet RPC that you chose yourself"
mkdir -p "$dir"
dir=$(cd "$dir" && pwd)
[ -n "$node_bin" ] && node_bin=$(cd "$(dirname "$node_bin")" && pwd)/$(basename "$node_bin")
cd "$(dirname "$0")"

for tool in tar zstd curl; do
  command -v "$tool" >/dev/null || die "needs $tool"
done
if command -v sha256sum >/dev/null; then
  sha256=(sha256sum)
elif command -v shasum >/dev/null; then
  sha256=(shasum -a 256)
else
  die 'needs sha256sum or shasum'
fi

echo "recover: checking SHA256SUMS"
required=(manifest.json archiver.tar.zst)
[ -n "$node_bin" ] || required+=(snapshot-service-image.tar.zst)
for file in "${required[@]}"; do
  [ -f "$file" ] || die "$file is missing from the bundle"
  grep -q "  $file\$" SHA256SUMS || die "SHA256SUMS does not list $file"
done
"${sha256[@]}" -c --ignore-missing --quiet SHA256SUMS || die 'a file does not match SHA256SUMS; download it again'

if [ -n "$node_bin" ]; then
  command -v node >/dev/null || die 'needs node'
  service() { node "$node_bin" "$@"; }
  read_manifest() { node -e "$1" <manifest.json; }
else
  command -v docker >/dev/null || die 'needs docker'
  echo "recover: loading the service image"
  image=$(zstd -dc snapshot-service-image.tar.zst | docker load | sed -n 's/^Loaded image: //p' | tail -n 1)
  [ -n "$image" ] || die 'docker load named no image'
  read_manifest() { docker run --rm -i --entrypoint node "$image" -e "$1" <manifest.json; }
  expected_id=$(read_manifest 'console.log(JSON.parse(require("fs").readFileSync(0)).service.imageId)')
  [ "$(docker image inspect -f '{{.Id}}' "$image")" = "$expected_id" ] ||
    die "image $image is not the image the manifest names ($expected_id)"
fi

field() { read_manifest "const m = JSON.parse(require('fs').readFileSync(0)); console.log($1)"; }
pinned_block=$(field 'm.pinnedBlockNumber')
rollup_version=$(field 'm.rollupVersion')
if [ "${#portals[@]}" -eq 0 ]; then
  read -r -a portals <<<"$(field 'm.portals.map(p => p.address).join(" ")')"
fi
[ "${#portals[@]}" -gt 0 ] || die 'no portal to check the snapshot against; pass --portal'
echo "recover: snapshot of rollup $rollup_version pinned at block $pinned_block"
echo "recover: checking it against these portals. Confirm each is a real zk.money portal of the frozen network from a source you trust:"
printf '  %s\n' "${portals[@]}"

[ -z "$(ls -A "$dir")" ] || die "$dir is not empty; pass --dir with a new directory"
echo "recover: unpacking into $dir/data"
mkdir "$dir/data"
zstd -dc archiver.tar.zst | tar -C "$dir/data" -xf -

portal_args=()
for portal in "${portals[@]}"; do
  portal_args+=(--portal "$portal")
done
# verify builds the trees itself and keeps them, so world_state.tar.zst is never unpacked here.
echo "recover: verifying. This replays every block and can take hours."
failed='verify failed; do not serve. If the error above is from the L1 RPC, fix the RPC and run again with a new --dir'
if [ -n "$node_bin" ]; then
  service verify --data-dir "$dir/data" --scratch-dir "$dir" "${portal_args[@]}" || die "$failed"
else
  docker run --rm --user "$(id -u):$(id -g)" -e L1_RPC_URL -v "$dir:/work" "$image" \
    verify --data-dir /work/data --scratch-dir /work "${portal_args[@]}" || die "$failed"
fi

url="http://127.0.0.1:$port"
if [ -n "$node_bin" ]; then
  service serve --data-dir "$dir/data" --host 127.0.0.1 --port "$port" &
else
  docker run --rm --init --user "$(id -u):$(id -g)" -p "127.0.0.1:$port:8080" -v "$dir:/work" "$image" \
    serve --data-dir /work/data &
fi
server=$!
trap 'kill "$server" 2>/dev/null || true' EXIT
trap 'exit 130' INT TERM

served=
for _ in $(seq 1 600); do
  served=$(curl -s -X POST "$url" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","method":"aztec_getBlockNumber","params":[],"id":1}' |
    sed -n 's/.*"result":"\{0,1\}\([0-9]*\).*/\1/p') || true
  [ -n "$served" ] && break
  kill -0 "$server" 2>/dev/null || die 'the server stopped before it answered'
  sleep 1
done
[ "$served" = "$pinned_block" ] || die "the server answers block '$served', not the pinned block $pinned_block"

cat <<EOF

recover: serving the verified snapshot at block $served on $url

In the zk.money desktop app, open Settings, then Endpoints, and paste this into "Old network node URL":

  $url

A browser blocks this URL until you turn off its local network access check.

Keep this running while you recover. Press Ctrl-C to stop it.
EOF
wait "$server"
