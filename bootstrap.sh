#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -f aztec_packages/bootstrap.sh ]; then
  git submodule update --init --recursive aztec_packages
fi

# Submodule bootstrap is a no-op when already up to date.
(cd aztec_packages && ./bootstrap.sh)

./noir-projects/bootstrap.sh
./l1-contracts/bootstrap.sh

corepack enable
(cd yarn-project && yarn install)
