# noir-projects

Noir circuits for oxide-infra (e.g. the stealth-deposit resolution circuit). Each
circuit is its own package directory with a `Nargo.toml`; `bootstrap.sh` iterates
over every `*/Nargo.toml`.

```
./bootstrap.sh                # compile every package
./bootstrap.sh format [--check]
./bootstrap.sh test
./bootstrap.sh clean-lite     # remove each package's target/
```

Requires the Aztec toolchain (`aztec-nargo`); install via `aztec-up`, or point
`NARGO=` at a `nargo` binary.
