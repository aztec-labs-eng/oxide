# Build the image

The enclave image is reproducible: the same source and the same deployment parameters always produce the same EIF and the same PCR0. That is what lets anyone check that a running enclave is running the audited code.

## Requirements

- A checkout of the [oxide repo](https://github.com/aztec-labs-eng/oxide) at the commit the portal's approved PCR0 was built from.
- Docker with BuildKit.
- `nitro-cli` for the final EIF step. It's only available on a Nitro-capable host, so build the EIF there.

## Deployment parameters

| Variable | Example | |
| --- | --- | --- |
| `PORTAL_ADDRESS` | `0xabc…` | L1 `OxidePortal` |
| `L2_TOKEN_ADDRESS` | `0x1f…` | `OxideToken` on Aztec |
| `L1_CHAIN_ID` | `1` or `11155111` | |
| `ROLLUP_VERSION` | | The Aztec rollup version the portal is bound to |

There are no defaults. A wrong value gives a different PCR0, which the portal won't accept.

## Build

```bash
export PORTAL_ADDRESS=0x...
export L2_TOKEN_ADDRESS=0x...
export L1_CHAIN_ID=1
export ROLLUP_VERSION=...

./enclave/build.sh
```

`build.sh`:

1. Builds the Docker image `oxide-tee-enclave:latest` from `enclave/Dockerfile`, passing the four parameters as build args. The Node base images are pinned by digest, and `SOURCE_DATE_EPOCH`, locale and timezone are fixed.
2. Writes the image ID to `enclave/image.id`.
3. If `nitro-cli` is present, builds `enclave/oxide-tee.eif` and writes its measurements to `enclave/measurements.json`.

## Check the measurement

```bash
jq -r .Measurements.PCR0 enclave/measurements.json
```

The portal stores `keccak256(PCR0)`. Check yours is approved:

```bash
PCR0=$(jq -r .Measurements.PCR0 enclave/measurements.json)
cast call $PORTAL_ADDRESS '$approvedTeePcr0(bytes32)(bool)' "$(cast keccak 0x$PCR0)" --rpc-url $L1_RPC_URL
```

If it returns `false`, you have the wrong commit or parameters, or this build was never approved. Once the portal owner has renounced, no new PCR0 can ever be approved for that portal.

## Reproducibility check

```bash
cd enclave && ./test/reproduce.sh
```

This builds twice and asserts the Docker image ID, and on a Nitro host the EIF hash and PCR0, are identical. Run it after touching the Dockerfile or rotating a pinned base image.
