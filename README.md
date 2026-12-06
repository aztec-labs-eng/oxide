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
VERSION=6.0.0 bash -i <(curl -sL https://install.aztec.network)
```

If `aztec-up` is already installed, run this instead:

```bash
aztec-up install 6.0.0
aztec-up use 6.0.0
```

The toolchain bundles Noir, Barretenberg, and Foundry at the versions it needs and exposes them as `aztec-nargo`, `aztec-bb`, and `aztec-forge` / `aztec-cast` / `aztec-anvil`. The build, test, and deploy scripts call only these prefixed commands, so you do not need a separate `nargo`, `bb`, or `forge` install. See the [toolchain install docs](https://docs.aztec.network/developers/getting_started_on_local_network#install-the-aztec-toolchain).

Then build everything:

```bash
./bootstrap.sh
```

obsidion-wallet reads five of the Noir packages from a committed pin. After you change one of them, re-pin it: see [`noir-projects/README.md`](noir-projects/README.md).

## CI3 tests

Use a Linux checkout at a path without spaces. In addition to the build tools above, use Bash 5 or later, yq v4, util-linux, procps, and xxd.

```bash
git submodule update --init ci3
./bootstrap.sh ci
./bootstrap.sh ci e2e_harness_seams
```

Use `./bootstrap.sh test_cmds` after installing dependencies to list tests without building. The Makefile builds Oxide once and queues checks, unit tests, and end-to-end suites for the CI3 test engine. Each standard Jest file gets its own task. A workspace with a custom test script runs as one task. CI3 sets concurrency from the CPUs available to the worker.

CI3 runs `ci-fast` on pull requests. This mode omits the three end-to-end suites that use the rollup prover. CI3 runs `ci-full` on protected `main` and `next` pushes. This mode runs all suites. Draft pull requests need the `ci-draft` label. Set the repository variables `CI3_AWS_ROLE_ARN`, `CI3_INSTANCE_PROFILE_NAME`, `CI3_SECURITY_GROUP_ID`, and `CI_LOGS_S3_LOCATION` to enable it. Set the log location to the CI3 log prefix with private read access. The GitHub Actions job links to the CI3 run log. Follow test links there to see individual output.

Set `CI3_CACHE_BUCKET` to a private S3 bucket to reuse Noir, L1, and TypeScript build outputs across CI3 runs. Give the CI3 worker permission to list the bucket and to read and write the Oxide build cache objects. Grant write access to trusted CI workers. A cache miss builds the outputs. Each run executes every scheduled test.

Allow the Oxide `main` and `pull_request` GitHub OIDC subjects to assume the AWS role for two hours. Add the `next` subject before the cutover reaches `next`. CI3 runs tests in privileged containers. The worker can access its instance profile and the short-lived GitHub clone token. Use the shared private CI3 worker profile. The `ci-required` check requires CI3, the separate format workflow, and the existing security checks.
