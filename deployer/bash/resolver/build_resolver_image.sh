#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo 'usage: build_resolver_image OUTPUT_JSON' >&2
  exit 2
fi

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)
output_file=$1
source_commit=$(git -C "$root" rev-parse HEAD)
tag="oxide-resolver:build-$source_commit"

umask 077
image_id_file=$(mktemp)
metadata_file=$(mktemp)
trap 'rm -f -- "$image_id_file" "$metadata_file"' EXIT

cd "$root"
# shellcheck source=deployer/bash/shared/image_build_cache.sh
source deployer/bash/shared/image_build_cache.sh
image_build_cache_args resolver
docker buildx build --platform linux/amd64 --provenance=false --sbom=false \
  "${IMAGE_BUILD_CACHE_FROM_ARGS[@]}" "${IMAGE_BUILD_CACHE_TO_ARGS[@]}" \
  --load --file yarn-project/resolver-service/Dockerfile \
  --iidfile "$image_id_file" --metadata-file "$metadata_file" --tag "$tag" .

build_id=$(cat "$image_id_file")
[[ $build_id =~ ^sha256:[a-f0-9]{64}$ ]] || {
  echo 'Docker did not report a valid image ID' >&2
  exit 1
}
config_digest=$(jq -r '."containerimage.config.digest" // empty' "$metadata_file")
if [[ -z $config_digest ]]; then
  config_digest=$(bash deployer/bash/shared/image_config_digest.sh "$tag")
  expected_build_id=$(jq -er '."containerimage.digest" | select(test("^sha256:[a-f0-9]{64}$"))' "$metadata_file")
else
  [[ $config_digest =~ ^sha256:[a-f0-9]{64}$ ]] || { echo 'Invalid image config digest' >&2; exit 1; }
  expected_build_id=$config_digest
fi
[[ $build_id == "$expected_build_id" ]] || {
  echo 'BuildKit image ID differs from build metadata' >&2
  exit 1
}
image_id=$config_digest
local_id=$(docker image inspect "$tag" --format '{{.Id}}')
[[ $local_id =~ ^sha256:[a-f0-9]{64}$ ]] || {
  echo 'Docker did not report a valid local image ID' >&2
  exit 1
}

# Exercise the native prover and witness solver on the target architecture.
docker run --rm --platform linux/amd64 --entrypoint sh "$tag" -ec '
  test -x "$OXIDE_RESOLVER_NOIR_EXECUTE_BINARY_PATH"
'

# Use a module file so Node workers do not inherit --input-type.
docker run --rm -i --platform linux/amd64 --entrypoint sh "$tag" -ec '
  cat > /repo/yarn-project/.resolver-image-check.mjs
  node /repo/yarn-project/.resolver-image-check.mjs
' <<'JS'
import { BackendType, BarretenbergSync } from '@aztec-foundation/bb.js';
import {
  MultiCallEntrypointArtifact,
  STANDARD_MULTI_CALL_ENTRYPOINT_CLASS_ID,
} from '@aztec-labs/standard-contracts/multi-call-entrypoint';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { getContractClassFromArtifact } from '@aztec-labs/stdlib/contract';

import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';
import { generateResolutionProof } from '@oxide/resolver-proof';

const publicKey = new Secp256k1Point(
  55066263022277343669578718895168534326250603453777594175500187360389116729240n,
  32670510020758816978083085130507043184471273380659243275938904335757337482424n,
);
const privateKey = new Uint8Array(32);
privateKey[31] = 1;

const result = await generateResolutionProof({
  day: Math.floor(Date.now() / 86_400_000),
  nonce: 1,
  userPublicKey: publicKey,
  resolverPublicKey: publicKey,
  userL2Address: AztecAddress.fromStringUnsafe(`0x${'0'.repeat(63)}1`),
  resolverPrivateKey: privateKey,
}, {
  threads: 2,
  noirExecuteBinaryPath: process.env.OXIDE_RESOLVER_NOIR_EXECUTE_BINARY_PATH,
});

if (result.publicInputs.length !== 12 || result.proof.length < 1_000) {
  throw new Error('resolver image did not produce the expected pinned proof');
}
console.log(`Native resolver proof passed (${result.proof.length} bytes)`);

// Wallet startup decodes v6 verification keys. Check it beside the v5 resolver proof in the same process.
await BarretenbergSync.initSingleton({ backend: BackendType.NativeSharedMemory, threads: 2 });
const walletContractClass = await getContractClassFromArtifact(MultiCallEntrypointArtifact);
if (!walletContractClass.id.equals(STANDARD_MULTI_CALL_ENTRYPOINT_CLASS_ID)) {
  throw new Error('v6 wallet contract class differs from its pinned class ID');
}
console.log('Native v6 wallet verification key passed');
BarretenbergSync.destroySingleton();
JS

mkdir -p "$(dirname "$output_file")"
jq -n --arg sourceCommit "$source_commit" --arg tag "$tag" --arg imageId "$image_id" \
  --arg configDigest "$config_digest" --arg localId "$local_id" \
  '{sourceCommit: $sourceCommit, tag: $tag, imageId: $imageId, configDigest: $configDigest, localId: $localId}' \
  > "$output_file"
