# Migration test — one-time local setup

Exactly what a fresh box needs before `migration/run.sh` runs green. AWS env `mitch` (account
694559095512, region us-east-1) scaffolding is assumed already terraform-seeded (ECR, launch template,
KMS, `/oxide/mitch/{shared,l1,versions/*}` SSM, secrets). See [README.md](./README.md) for the run.

## 1. Aztec toolchains (native aztec-up, NOT the old docker install)

```bash
# If an old docker-based ~/.aztec exists (only has bin/aztec + .aztec-run), move it aside first:
mv ~/.aztec ~/.aztec.old-docker-bak
bash <(curl -sL https://install.aztec.network)        # installs native aztec-up
~/.aztec/bin/aztec-up install 4.3.0
~/.aztec/bin/aztec-up install 5.0.0-nightly.20260528
```

`~/.aztec/bin` only carries `aztec-up`; the real tools live under `~/.aztec/versions/<v>/{internal-bin,node_modules/.bin}` and `~/.aztec/current` (symlink → 5.0.0).

## 2. nargo pins

```bash
ln -sf ~/.aztec/versions/4.3.0/internal-bin/nargo ~/bin/nargo   # NARGO_V4 (matches bb 4.3.0)
# v5's noir build defaults NARGO to `aztec-nargo`, which the native install doesn't put on PATH.
# Shim it to the 5.0.0 nargo (v4 always passes NARGO explicitly, so it's unaffected):
cat > ~/.aztec/bin/aztec-nargo <<'EOF'
#!/usr/bin/env bash
exec "$HOME/.aztec/versions/5.0.0-nightly.20260528/internal-bin/nargo" "$@"
EOF
chmod +x ~/.aztec/bin/aztec-nargo
```

## 3. Docker node images

```bash
docker pull aztecprotocol/aztec:4.3.0
docker pull aztecprotocol/aztec:5.0.0-nightly.20260528
```

## 4. Trees

- **v4** = this checkout (branch `mitch/oxide-mitch-env`, Aztec 4.3.0, owns `migration/` + vendored `oxide-infra/`). `OXIDE_V4_DIR` defaults to `~/apps/oxide`, so: `ln -sfn <checkout> ~/apps/oxide`.
- **v5** = git worktree, path name `oxide-v5` is required by `OXIDE_V5_DIR`: `git worktree add ~/apps/oxide-v5 mitch/jan-v5-rebased` (Aztec 5.0.0-nightly.20260528).
- **harness** = vendored in-tree at `migration/harness` (a frozen snapshot of `just-mitch/migration-test-infra`); `HARNESS_DIR` defaults there, so there is nothing to clone. Its `scripts/lib.sh` defaults to v4=4.3.0 / v5=5.0.0-nightly.20260528 and the harness runs from those defaults — no `.env` needed.

## 5. Auth + PATH

```bash
gh auth setup-git                                     # git over https for the worktree fetch
aws sso login --profile oxide
export PATH="$HOME/.aztec/bin:$HOME/bin:$PATH"         # + the orchestrator prepends current/internal-bin
export AWS_PROFILE=oxide AWS_DEFAULT_REGION=us-east-1
```

## Run

```bash
migration/run.sh            # steps 1..9 (teardown is opt-in)
migration/run.sh --only teardown --teardown   # terminate both Nitro EC2 hosts when done
```

The orchestrator is clean-room safe on a re-`make up`'d anvil: `reset_stale_version_ssm` drops a
version's codeless deploy-output SSM handles before each deploy, and drain refunds are sent from a
dedicated EOA (acct1) so they don't race the sequencer's acct0 nonce.
