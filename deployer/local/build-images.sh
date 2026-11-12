#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

platform=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')
case "$platform" in
  linux/amd64|linux/arm64) export DOCKER_DEFAULT_PLATFORM="$platform" ;;
  *) echo "Unsupported Docker platform: $platform" >&2; exit 1 ;;
esac

dockerfile=yarn-project/resolver-service/Dockerfile
docker build -f "$dockerfile" --target resolver-build -t oxide-local-builder:dev .
docker build -f "$dockerfile" --target runtime-base -t oxide-local-runtime-base:dev .
docker build -f deployer/local/Dockerfile -t oxide-local-runtime:dev .
