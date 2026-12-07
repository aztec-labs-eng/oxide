# Oxide

Oxide is a token bridge between Ethereum and Aztec. A portal contract on Ethereum holds the deposited ERC-20 tokens. Users can transfer private balances on Aztec and withdraw their tokens to Ethereum.

Aztec uses proofs to verify transactions. An AWS Nitro enclave independently checks that the amounts balance. Before the portal pays a withdrawal, it checks the proven Aztec state and a signature from a registered enclave. If a portal freezes, users can recover their tokens on Ethereum through refunds. [How Oxide works](https://oxide.aztec-labs.com/guide/how-it-works)

This repository contains the bridge contracts, the TypeScript SDK, and the enclave software. The [Oxide documentation](https://oxide.aztec-labs.com/) explains how to integrate contracts, use the SDK, and run an enclave.

## Environment setup

The build needs Node.js 24 with Corepack, GNU Parallel, jq, GNU tar, and the Aztec toolchain.

Install the system packages.

```bash
# Ubuntu
sudo apt install parallel jq tar

# macOS
brew install parallel jq gnu-tar
```

Install the Aztec toolchain at the release pinned in `aztec-toolchain.sh`:

```bash
VERSION=6.0.0 bash -i <(curl -sL https://install.aztec.network)
```

If `aztec-up` is already installed, run this instead:

```bash
aztec-up install 6.0.0
aztec-up use 6.0.0
```

The toolchain bundles Noir, Barretenberg, and Foundry at the versions it needs and exposes them as `aztec-nargo`, `aztec-bb`, and `aztec-forge` / `aztec-cast` / `aztec-anvil`. The build, test, and deploy scripts call only these prefixed commands, so you do not need a separate `nargo`, `bb`, or `forge` install. See the [toolchain install docs](https://docs.aztec.network/developers/getting_started_on_local_network#install-the-aztec-toolchain).

From the repository root, run these commands to enable Yarn and build Oxide.

```bash
corepack enable
./bootstrap.sh
```

obsidion-wallet reads five of the Noir packages from a committed pin. After you change one of them, re-pin it: see [`noir-projects/README.md`](noir-projects/README.md).

## License

Apache License 2.0. See [`LICENSE`](LICENSE). Files with their own SPDX header or copyright notice, such as the vendored MIT attestation code, keep that license.
