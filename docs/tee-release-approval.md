# TEE PCR0 approval

The [TEE release workflow](../.github/workflows/tee-release.yml) runs the
`simulate` mode of [`tee_pcr0_approval.sh`](../tools/deploy/bash/tee/tee_pcr0_approval.sh)
after publishing the EIF manifest. It reads the exact S3 manifest version from
the publisher receipt and verifies its SHA256. The separate, manually
dispatched [approval workflow](../.github/workflows/tee-pcr0-approval.yml) runs
the same checks before its `approve` mode signs a transaction. Neither mode
uses Terraform.

The script derives `pcr0Hash = keccak256(hex-decode(manifest.measurements.PCR0))`.
This is the one `bytes32` argument to `OxidePortal.approveTeePcr0`. It rejects
Nitro's debug-mode measurement. The script checks the L1 chain, the Portal
address from the manifest, Portal code, owner, rollup version, initialized
state, and L2 recipient against the manifest. Approval mode also checks that
the token exists at the Aztec node's `proven` tip with the same Portal binding,
and that the node's L1 chain and Rollup match the manifest and live Portal.
The keystore address must equal the on-chain owner. If the PCR0 hash is already
approved, it reports that state without sending another transaction.

For a new approval, the script simulates the owner call and submits the exact
calldata with the keystore. The workflow sets `APPROVAL_TX_HASH_FILE` so the
transaction hash is saved before waiting for confirmation. It waits for 12
confirmations by default, checks the successful
receipt and `TEEPcr0Approved` event, checks the transaction target, sender and
calldata, then reads back `$approvedTeePcr0(pcr0Hash)`. Supply an existing
transaction hash to `approve` to complete verification after an interrupted
run without submitting again.

## Manual workflow dispatch

Select the GitHub environment holding the existing core-deployment Portal
owner credentials. Copy the bare manifest reference from the TEE release
receipt into `manifest_reference`:

```sh
jq -c '.enclave.manifest' release-receipt.json
```

The reference has `bucket`, `key`, `versionId`, and `sha256`. The approval
workflow reads `CORE_L1_RPC_URL`, `CORE_AZTEC_NODE_URL`,
`CORE_AZTEC_NODE_API_KEY`, `CORE_PORTAL_OWNER_KEYSTORE_JSON`, and
`CORE_PORTAL_OWNER_KEYSTORE_PASSWORD` from environment secrets. The labeled
Ubuntu runner needs AWS read access to the manifest version, `aws`, `jq`, GNU
`sha256sum`, and Foundry `cast`. The environment can require reviewer approval
before the job receives the owner credentials.

If a run stops after submission, retrieve `transaction-hash.txt` from its
artifact or log and dispatch again with the same manifest reference and the
`transaction_hash` input. The workflow uploads its simulation, approval record,
and transaction hash; its temporary keystore and password files are removed.

For local use on the prepared runner, save the manifest reference JSON and run:

```sh
L1_RPC_URL=... \
  bash tools/deploy/bash/tee/tee_pcr0_approval.sh simulate manifest-ref.json

L1_RPC_URL=... AZTEC_NODE_URL=... AZTEC_NODE_API_KEY=... \
OWNER_KEYSTORE=/path/to/owner.json OWNER_KEYSTORE_PASSWORD_FILE=/path/to/password \
  bash tools/deploy/bash/tee/tee_pcr0_approval.sh approve manifest-ref.json
```

Build the deployment tools first with `corepack yarn deploy:build`. The proven check
runs before a new approval transaction; simulation and transaction recovery do
not require it. Approval does not renounce Portal ownership.

`OxidePortal` has no PCR0 revocation method. The signed owner transaction is a
separate release decision and never runs automatically from a successful build.
