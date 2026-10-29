# Noir pins

obsidion-wallet builds seven of the Noir packages in this directory. It does not compile them. It reads their compiled artifacts from a pin committed here, so a deployed contract class or the verification key of a deployed refund verifier changes only when somebody re-pins on purpose.

## What is pinned

`pin.sh` lists the pinned packages:

| Package | Kind | What a new build output changes |
|---|---|---|
| `oxide_token_contract` | contract | its class id, which the wallet records |
| `broadcaster_contract` | contract | its class id, which the wallet records |
| `passkey_test_account_contract` | test contract | the sandbox only |
| `name_notification_test_contract` | test contract | the sandbox only |
| `frozen_notes_refund` | refund circuit | its verification key, and so its L1 verifier |
| `frozen_deposits_refund` | refund circuit | its verification key, and so its L1 verifier |
| `unprocessed_deposit_refund` | refund circuit | its verification key, and so its L1 verifier |

Two files hold the pin:

- `pinned-noir-artifacts.tar.gz` has `<package>/<artifact>.json` for each package and `<package>/vk` for each circuit. The `vk` is the EVM key that the circuit's verifier in `l1-contracts/src/generated/` is generated from.
- `pinned-noir-artifacts.json` records the sha256 of each file in the archive and the class id of each contract.

The pin holds no local paths and has fixed archive metadata, so re-pinning unchanged output gives the same bytes on any machine.

`resolver_circuit` is pinned separately, in `resolver_circuit/pinned/`, with its own `resolver_circuit/repin.sh`.

## When to re-pin

Re-pin a package when what it builds differs from its pin. A change to its Noir source, its Noir dependencies, aztec-nr or the compiler can cause that.

CI tells you. `ci-e2e` builds the tree, then runs `./noir-projects/pin.sh --check`, which fails with:

```
FAIL: what <package> builds differs from its pin. Repin with ./noir-projects/pin.sh <package> and commit.
```

On a draft pull request, `ci-e2e` runs only with the `ci-draft` label. To check before that, run the same command locally after a build.

## Re-pin a package

You need GNU tar (`brew install gnu-tar` on macOS) and `yarn install` in `yarn-project/`.

1. Build the package: `./noir-projects/bootstrap.sh <package>`.
2. Pin it: `./noir-projects/pin.sh <package>`. Omit the package to re-pin every listed package.
3. Review `git diff noir-projects/pinned-noir-artifacts.json`. A changed `classId` is a new contract class. A changed `<circuit>/vk` sha256 is a new verification key.
4. Commit `pinned-noir-artifacts.tar.gz` and `pinned-noir-artifacts.json` together.

## Effects in obsidion-wallet

The wallet takes a new pin when it bumps its `vendor/oxide` submodule.

- **Token or broadcaster with a new class id.** The wallet's build fails ("Oxide re-pinned it") until a wallet developer records the new pin. The wallet then bundles a new class, which needs a deployment. Agree on it with the wallet team before you merge.
- **Refund circuit with a new verification key.** The wallet extracts the new circuit with no check. A deployed portal holds its refund verifiers as immutables, so refunds against it need the old circuit. Tell the wallet team before you merge.
- **Test contract.** Only the wallet's sandbox uses it. No action is needed.

The wallet's side is in `docs/conventions/pinned-contracts.md` in obsidion-wallet.
