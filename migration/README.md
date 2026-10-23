# Migration source artifacts

The inter-rollup migration tests of a later release run this release as a source: an old deployment that users migrate from. This directory builds the artifact that the migration tests run.

- `build-source-artifact.sh <commit> <output directory>` checks out the commit in a clean worktree, builds it with the commit's own Aztec toolchain, stages it, checks it, and packs `oxide-source-<commit>-<platform>.tar.zst` with its sha256.
- `stage-source-artifact.sh [--from-checkout] <built checkout> <stage directory>` stages the source runner (`yarn-project/end-to-end/src/migration_runner`) with its own Node, its toolchain's `forge`, the compiled circuits and the Barretenberg reference strings. It then starts the runner with only the artifact's own tools on its environment. `--from-checkout` stages the code under test for the current-code source.
- `.github/workflows/migration-artifacts.yml` builds and publishes the artifact of each `prod/v*` or `migration-test/*` tag, or of a tag or commit that a manual run names. A `migration-test/*` tag publishes a commit before it reaches `main`. It never replaces a published artifact.

The runner speaks the versioned protocol of `yarn-project/migration-lib`. The runner of this release speaks protocols 1 and 2, and the artifact manifest lists both. The source entry names the protocol, and the migration tests send every request in it. `build-source-artifact.sh` prints the highest protocol of the manifest. Protocol 2 lets the destination name the executor of a refund. The migration tests pin each source by its commit and by the sha256 of its artifact.
