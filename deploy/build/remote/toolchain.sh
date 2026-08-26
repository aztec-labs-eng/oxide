#!/usr/bin/env bash
# Idempotent remote-builder toolchain installation. EC2 Image Builder bakes this exact script into
# the shared AMI; the SSM wrapper also ships it to stock Ubuntu as the explicit recovery path.

set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
export HOME="${HOME:-/root}"

NODE_VERSION="${OXIDE_NODE_VERSION:-v24.19.0}"
NODE_SHA256="${OXIDE_NODE_SHA256:-14b342e71204f811bde6153be8e04b62aef63c236fef92b55f9c83154b409647}"
YQ_VERSION="${OXIDE_YQ_VERSION:-v4.45.4}"
YQ_SHA256="${OXIDE_YQ_SHA256:-b96de04645707e14a12f52c37e6266832e03c29e95b9b139cddcae7314466e69}"
AWS_CLI_VERSION="${OXIDE_AWS_CLI_VERSION:-2.35.21}"
AZTEC_VERSION="${AZTEC_VERSION:-5.2.0}"
FOUNDRY_VERSION="${FOUNDRY_VERSION:-v1.4.1}"
MARKER_DIR=/opt/oxide-builder
SCRIPT_SHA="$(sha256sum "${BASH_SOURCE[0]}" | awk '{print $1}')"
TOOLCHAIN_ID="$(printf '%s\n' "$SCRIPT_SHA:$NODE_VERSION:$YQ_VERSION:$AWS_CLI_VERSION:$AZTEC_VERSION:$FOUNDRY_VERSION" \
  | sha256sum | awk '{print $1}')"

export PATH="$HOME/.foundry/bin:$HOME/.aztec/current/bin:$HOME/.aztec/current/node_modules/.bin:$HOME/.aztec/bin:$PATH"

validate() {
  [ "$(node --version)" = "$NODE_VERSION" ]
  yq --version | grep -F "$YQ_VERSION" >/dev/null
  aws --version 2>&1 | grep -F "aws-cli/${AWS_CLI_VERSION}" >/dev/null
  docker --version >/dev/null
  docker buildx version >/dev/null
  forge --version >/dev/null
  aztec --version >/dev/null
  git --version >/dev/null
  jq --version >/dev/null
}

systemctl enable --now docker >/dev/null 2>&1 || true
if [ -f "$MARKER_DIR/toolchain.sha256" ] \
  && [ "$(cat "$MARKER_DIR/toolchain.sha256")" = "$TOOLCHAIN_ID" ] \
  && validate; then
  echo "Prebuilt Oxide builder toolchain is current."
  exit 0
fi

apt-get update -q
apt-get install -yq \
  docker.io docker-buildx git curl jq ca-certificates build-essential python3 python3-setuptools unzip xz-utils
systemctl enable --now docker

curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-x64.tar.xz"
echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c -
rm -rf /opt/node
mkdir -p /opt/node
tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1
for binary in node npm npx corepack; do
  ln -sf "/opt/node/bin/${binary}" "/usr/local/bin/${binary}"
done
rm -f /tmp/node.tar.xz
corepack enable

curl -fsSLo /tmp/yq \
  "https://github.com/mikefarah/yq/releases/download/${YQ_VERSION}/yq_linux_amd64"
echo "${YQ_SHA256}  /tmp/yq" | sha256sum -c -
install -m 0755 /tmp/yq /usr/local/bin/yq
rm -f /tmp/yq

curl -fsSLo /tmp/awscliv2.zip \
  "https://awscli.amazonaws.com/awscli-exe-linux-x86_64-${AWS_CLI_VERSION}.zip"
rm -rf /tmp/aws
unzip -q /tmp/awscliv2.zip -d /tmp
AWS_INSTALL_ARGS=()
[ ! -d /usr/local/aws-cli ] || AWS_INSTALL_ARGS=(--update)
/tmp/aws/install ${AWS_INSTALL_ARGS[@]+"${AWS_INSTALL_ARGS[@]}"} >/dev/null
rm -rf /tmp/aws /tmp/awscliv2.zip

curl -fsSL https://foundry.paradigm.xyz | bash >/dev/null
export PATH="$HOME/.foundry/bin:$PATH"
foundryup --install "$FOUNDRY_VERSION" >/dev/null

# Aztec 5.2.0 requires the copying Foundryup release; newer symlink activation leaves dangling tools.
curl -fsSL https://install.aztec.network \
  | VERSION="$AZTEC_VERSION" NON_INTERACTIVE=1 FOUNDRYUP_VERSION=0.0.1 bash >/dev/null
export PATH="$HOME/.aztec/current/bin:$HOME/.aztec/current/node_modules/.bin:$HOME/.aztec/bin:$PATH"
for candidate in "$HOME/.aztec/current/internal-bin/nargo" "$HOME/.aztec/current/bin/nargo"; do
  [ ! -x "$candidate" ] || ln -sf "$candidate" "$HOME/.aztec/bin/nargo"
done

validate
mkdir -p "$MARKER_DIR"
printf '%s\n' "$TOOLCHAIN_ID" > "$MARKER_DIR/toolchain.sha256"
chmod 0644 "$MARKER_DIR/toolchain.sha256"
echo "Oxide builder toolchain installed and validated."
