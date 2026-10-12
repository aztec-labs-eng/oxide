# oxide_poc

## Environment setup

The build needs Node.js 24, GNU Parallel, jq, and the Aztec toolchain. Nothing else.

Install GNU Parallel and jq with your package manager:

```bash
# Ubuntu
sudo apt install parallel jq

# macOS
brew install parallel jq
```

Install the Aztec toolchain at the release pinned in `aztec-toolchain.sh`:

```bash
VERSION=6.0.0-nightly.20261008 bash -i <(curl -sL https://install.aztec.network)
```

If `aztec-up` is already installed, run this instead:

```bash
aztec-up install 6.0.0-nightly.20261008
aztec-up use 6.0.0-nightly.20261008
```

The toolchain bundles Noir, Barretenberg, and Foundry at the versions it needs and exposes them as `aztec-nargo`, `aztec-bb`, and `aztec-forge` / `aztec-cast` / `aztec-anvil`. The build, test, and deploy scripts call only these prefixed commands, so you do not need a separate `nargo`, `bb`, or `forge` install. See the [toolchain install docs](https://docs.aztec.network/developers/getting_started_on_local_network#install-the-aztec-toolchain).

Then build everything:

```bash
./bootstrap.sh
```
