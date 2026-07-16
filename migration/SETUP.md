# Migration e2e — one-time local setup

Exactly what a fresh box needs before `migration/run.sh` runs green. The `dev` AWS env scaffolding (bootstrap, shared env layer, seeds, secrets) is assumed already deployed; preflight verifies it.

## 1. Aztec toolchains

```bash
bash <(curl -sL https://install.aztec.network)   # native aztec-up
aztec-up install 4.3.0                            # v4 tree's pin
aztec-up install 5.0.0                            # must match the v5 tree's (main's) @aztec pin
```

`~/.aztec/current` must point at the v5 version (the orchestrator prepends `current/internal-bin` to PATH for forge/cast and builds the v5 tree with the ambient toolchain).

## 2. nargo pins

```bash
# NARGO_V4: the nargo whose ACIR wire format bb 4.3.0 can transpile (the v4 deploy pins it explicitly).
ln -sf ~/.aztec/versions/4.3.0/internal-bin/nargo ~/bin/nargo

# The v5 noir build defaults NARGO to `aztec-nargo`, which the native install doesn't put on PATH; shim it:
cat > ~/.aztec/bin/aztec-nargo <<'EOF'
#!/usr/bin/env bash
exec "$HOME/.aztec/versions/5.0.0/internal-bin/nargo" "$@"
EOF
chmod +x ~/.aztec/bin/aztec-nargo
```

## 3. Trees

Three checkouts: this one (the driver — only `migration/` runs here, no yarn install needed) plus one worktree per version branch, expected at `<driver>-v4` and `<driver>-v5` (override with `OXIDE_V4_DIR` / `OXIDE_V5_DIR`). A fresh worktree needs the full bootstrap (submodules, noir contracts, forge, TS codegen + build), not just an install. The v4 noir build must compile with the 4.3.0-matched nargo, so its bootstrap pins `NARGO`:

```bash
git worktree add "$(pwd)-v4" v4
(cd "$(pwd)-v4" && PATH="$HOME/.aztec/bin:$PATH" NARGO="$HOME/bin/nargo" ./bootstrap.sh)

git worktree add "$(pwd)-v5" main
(cd "$(pwd)-v5" && PATH="$HOME/.aztec/bin:$PATH" ./bootstrap.sh)
```

## 4. Auth + PATH + tools

```bash
export AWS_PROFILE=oxide-tee                     # or the name of the dev account profile in your setup
aws sso login                                    # account 694559095512, us-east-1
export PATH="$HOME/.aztec/bin:$HOME/bin:$PATH"
```

Docker (the enclave/relayer image builds), `jq`, `curl`, `node`, `yarn`, `python3`.

## Run

```bash
migration/run.sh                              # steps 1..8
migration/run.sh --only teardown --teardown   # terminate both labels' EC2 hosts when done
```
