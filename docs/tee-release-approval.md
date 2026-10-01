# TEE PCR0 approval

The [host build](../.github/workflows/tee-release.yml) simulates approval
against its published host record. Dispatch the separate
[approval workflow](../.github/workflows/tee-pcr0-approval.yml) with the exact
`{path,sha256}` from `dist/tee-release/host-ref.json` as
`host_release_reference`. The record is fetched from the configured private
releases bucket and checked against its core receipt before any owner call.

The script hashes the host record's PCR0 as
`keccak256(hex-decode(measurements.PCR0))` and rejects Nitro debug mode. It
checks the L1 chain, Portal code and owner, rollup version, initialized state,
and L2 recipient. Before a new approval it also checks the L2 token at the
Aztec checkpointed tip. It does not wait for the token to be proven, and
neither does upstream's `approve-pcr0`. It simulates the owner call, signs
only with the Portal owner keystore, waits for confirmations, verifies the
transaction and event, and reads the approval mapping back. An already
approved PCR0 causes no new transaction.

```sh
export AWS_PROFILE=zkmoney-dev TARGET_ENVIRONMENT=dev
source tools/deploy/bash/shared/load_deploy_env.sh ENCLAVE_RELEASE_BUCKET=RELEASE_BUCKET \
  L1_RPC_URL AZTEC_NODE_URL AZTEC_NODE_API_KEY
corepack yarn deploy:build
bash tools/deploy/bash/tee/tee_pcr0_approval.sh simulate host-ref.json
OWNER_KEYSTORE=/path/to/owner.json OWNER_KEYSTORE_PASSWORD_FILE=/path/to/password \
  bash tools/deploy/bash/tee/tee_pcr0_approval.sh approve host-ref.json
```

If confirmation waiting is interrupted, supply the existing transaction hash
as the third argument. The workflow stores the transaction hash and approval
evidence in a run artifact. Approval is an explicit owner decision; a build
never signs it.

Renounce Portal ownership only once the approved enclave is proven to work.
After the fleet is verified, dispatch the workflow again with the same
`host_release_reference`, `renounce_owner` set and the fleet's verified receipt
as `fleet_reference`. Approval finds the PCR0 already approved; the renounce
step then runs. Renouncing is irreversible: no further PCR0 can be approved, so
any enclave change needs a new bridge.

The step requires a fleet receipt that is ready on this host release and names
its core, and this release's PCR0 approved on the Portal. It simulates and sends
`renounceOwnership()` with the same keystore, checks the `OwnershipTransferred`
event and reads back a zero owner. A Portal that is already renounced reports
`alreadyRenounced` without a transaction. The record joins the approval evidence
in the run artifact, and the next composed entry reads the zero `portalOwner`
live. Locally, run `tee_pcr0_approval.sh renounce host-ref.json fleet-ref.json`
with the same keystore variables.
