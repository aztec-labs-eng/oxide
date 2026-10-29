# Noir pins

obsidion-wallet builds seven of the Noir packages in this directory. It does not compile them. It reads their compiled artifacts from a pin committed here. `./bootstrap.sh` re-pins on every build, and CI requires a label before a PR moves a deployed class id or a refund verifier's key.

## What is pinned

`pin.sh` lists the pinned packages:

| Package | Kind | What a moved class id or vk breaks | Label |
|---|---|---|---|
| `oxide_token_contract` | core | the live network, until users migrate to the new core and portals | `l2-core-breaking` |
| `broadcaster_contract` | periphery | the live network, until the new contract is deployed | `l2-periphery-breaking` |
| `passkey_test_account_contract` | test | the wallet's sandbox only | none |
| `name_notification_test_contract` | test | the wallet's sandbox only | none |
| `frozen_notes_refund` | refund | the next migration: deployed portals keep their verifiers | `refund-circuit-breaking` |
| `frozen_deposits_refund` | refund | the next migration: deployed portals keep their verifiers | `refund-circuit-breaking` |
| `unprocessed_deposit_refund` | refund | the next migration: deployed portals keep their verifiers | `refund-circuit-breaking` |

Two files hold the pin:

- `pinned-noir-artifacts.tar.gz` has `<package>/<artifact>.json` for each package and `<package>/vk` for each circuit. The `vk` is the EVM key that the circuit's verifier in `l1-contracts/src/generated/` is generated from.
- `pinned-noir-artifacts.json` records the sha256 of each file in the archive, the class id of each contract, and each package's kind.

The pin holds no local paths and has fixed archive metadata, so re-pinning unchanged output gives the same bytes on any machine.

`resolver_circuit` is pinned separately, in `resolver_circuit/pinned/`, with its own `resolver_circuit/repin.sh`.

## Re-pin

`./bootstrap.sh` re-pins at the end of its build. A change that moves what a pinned package builds therefore rewrites `pinned-noir-artifacts.tar.gz` and `pinned-noir-artifacts.json` in your tree. A change to its Noir source, its Noir dependencies, aztec-nr or the compiler can do that. Commit both files with the change.

After a narrower build, such as `./noir-projects/bootstrap.sh <package>`, re-pin with `./noir-projects/pin.sh <package>`. Pinning needs GNU tar (`brew install gnu-tar` on macOS) and `yarn install` in `yarn-project/`.

Review `git diff noir-projects/pinned-noir-artifacts.json` before you commit. A changed `classId` is a new contract class. A changed `<circuit>/vk` sha256 is a new verification key.

## What CI checks

- **`ci-e2e`** builds the tree with `./bootstrap.sh` and fails when the committed pin differs from the one the build wrote. The failed run uploads the re-pinned files as its `noir-pins` artifact.
- **`Noir pin gate`** compares the pin with the PR's merge base. It fails when the PR moves a class id or a refund circuit's vk without the label of that package's kind, in the table above. Adding the label reruns only this gate, in seconds.

On a draft pull request, both run only with the `ci-draft` label.

## Effects in obsidion-wallet

The wallet takes a new pin when it bumps its `vendor/oxide` submodule.

- **Token or broadcaster with a new class id.** The wallet's build fails ("Oxide re-pinned it") until a wallet developer records the new pin. The wallet then bundles a new class: a periphery class needs a deployment, and a core class needs a migration. Agree on it with the wallet team before you merge.
- **Refund circuit with a new verification key.** The wallet extracts the new circuit with no check. A deployed portal holds its refund verifiers as immutables, so refunds against it need the old circuit. Tell the wallet team before you merge.
- **Test contract.** Only the wallet's sandbox uses it. No action is needed.

The wallet's side is in `docs/conventions/pinned-contracts.md` in obsidion-wallet.
