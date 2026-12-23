# Noir pins

obsidion-wallet does not compile the Noir packages it uses from this directory. It reads their compiled artifacts from a pin committed here.

## What is pinned

`pin.sh` lists the pinned packages and their kinds. A package's kind says what a moved class id or vk breaks:

| Package | Kind | What a moved class id or vk breaks |
|---|---|---|
| `oxide_token_contract` | core | the live network, until users migrate to the new core and portals |
| `passkey_test_account_contract` | test | nothing: only tests and the wallet's sandbox use it |
| `deposit_auth_contract` | periphery | the live network, until the new contract and the portals that name it are deployed |
| `zkpassport_credentials_contract` | periphery | the live network, until the new contract is deployed |
| `zkpassport_policy_evaluator_contract` | periphery | the live network, until the new contract is deployed |
| `stub_credentials_contract` | test | nothing: only tests use it |
| `frozen_notes_refund` | refund | the next migration: deployed portals keep their verifiers |
| `frozen_deposits_refund` | refund | the next migration: deployed portals keep their verifiers |
| `unprocessed_deposit_refund` | refund | the next migration: deployed portals keep their verifiers |

Two files hold the pin:

- `pinned-noir-artifacts.tar.gz` has `<package>/<artifact>.json` for each package and `<package>/vk` for each circuit. The `vk` is the EVM key that the circuit's verifier in `l1-contracts/src/generated/` is generated from.
- `pinned-noir-artifacts.json` records the sha256 of each file in the archive, the class id of each contract, and the kind of each package.

The pin holds no local paths and has fixed archive metadata, so re-pinning unchanged output gives the same bytes on any machine.

## Re-pin

`./bootstrap.sh` re-pins at the end of its build. A change to a pinned package's Noir source, its dependencies, aztec-nr or the compiler can change what the package builds. The build then rewrites both pin files in your tree. Commit them with the change.

After a narrower build, such as `./noir-projects/bootstrap.sh <package>`, re-pin with `./noir-projects/pin.sh <package>`. Pinning needs GNU tar (`brew install gnu-tar` on macOS) and `yarn install` in `yarn-project/`.

Before you commit, read `git diff noir-projects/pinned-noir-artifacts.json`. A changed `classId` is a new contract class. A changed sha256 of `<circuit>/vk` is a new verification key.

## What CI checks

- **`ci-e2e`** builds the tree with `./bootstrap.sh`. It fails when the pin files are not committed, or differ from the pin that the build wrote. The failed run uploads the re-pinned files as its `noir-pins` artifact.
- **`Noir pin gate`** compares the pin with the PR's merge base. It fails when the PR moves a class id or vk of any kind but test, unless the PR has the `noir-pin-breaking` label. Its message names each moved package and what it breaks. Adding the label reruns only this gate, in seconds.

On a draft PR, both run only with the `ci-draft` label.

## Effects in obsidion-wallet

The wallet takes a new pin when it bumps its `vendor/oxide` submodule.

- **Token with a new class id.** The wallet's build fails ("Oxide re-pinned it") until a wallet developer records the new pin. A new core class then needs a migration. Agree on it with the wallet team before you merge.
- **Periphery contract with a new class id.** The new class needs a deployment. Agree on it with the wallet team before you merge.
- **Refund circuit with a new verification key.** The wallet takes the new circuit with no check. A deployed portal keeps its refund verifiers, so refunds against it need the old circuit. Tell the wallet team before you merge.
- **Test contract.** No action is needed.

The wallet documents its side in `docs/conventions/pinned-contracts.md` in obsidion-wallet.

## The zkPassport dependency

`zkpassport_policy_evaluator_contract` builds on zkpassport-packages through nargo git dependencies. Its `Nargo.toml` names the ref. No other package depends on it: `zkpassport_credentials_contract` knows only `zkpassport_policy_evaluator_interface`. `bootstrap.sh` copies the compiled zkPassport registry for the TXE tests from nargo's checkout of that ref into the package's `target/`. The pin of the package thus also holds this registry artifact.

Nargo clones a ref name once and does not update the clone. After the ref moves, remove `~/nargo/github.com/zkpassport/zkpassport-packages/<ref>` before a local build.

The package names the `aztec-nr` tag that zkpassport-packages names, so the build has one `aztec` crate. `zkpassport_policy_evaluator_interface` and the packages that depend on it name the same tag. This tag can be newer than the toolchain release in `aztec-toolchain.sh`. `bootstrap.sh` stops if the `.aztecrc` of the ref is not that tag.
