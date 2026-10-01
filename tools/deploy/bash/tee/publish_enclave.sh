#!/usr/bin/env bash
# Publish the EIF only after two independent builds agree.
set -euo pipefail

cd "$(dirname "$0")/../../../.."
[[ $# == 4 ]] || { echo 'usage: publish_enclave.sh FIRST_DIR SECOND_DIR BUCKET REF_FILE' >&2; exit 2; }
first=$1 second=$2 bucket=$3 reference_file=$4
: "${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required}"

for file in source.commit context.json builder.json image.id measurements.json; do
  cmp "$first/$file" "$second/$file"
done
[[ $(cat "$first/source.commit") == "$(git rev-parse HEAD)" ]] || {
  echo 'EIF source commit differs from checkout' >&2; exit 1;
}
[[ -z $(git status --porcelain --untracked-files=all) ]] || {
  echo 'source tree must be clean and committed' >&2; exit 1;
}
[[ $(stat -c %s "$first/oxide.eif") -le 5000000000 ]] || {
  echo 'EIF exceeds the 5 GB S3 PutObject limit' >&2; exit 1;
}

corepack yarn deploy publish_catalog_artifact "$first/oxide.eif" "$bucket" "$TARGET_ENVIRONMENT" eif oxide.eif > "$reference_file"
