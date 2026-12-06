# Deploy a portal

A portal bridges one ERC-20 to one Aztec rollup version. Portals are grouped by bridge factory: a factory's portals share one `TeeRegistry`, and so one enclave image, one rollup version and one set of refund verifiers. Deploy a new portal to bridge a new token. Deploy a new bridge factory for a new enclave image, a new portal or token code, or a new rollup.

## What a deployment contains

| Unit | Part | Layer | Role |
| --- | --- | --- | --- |
| Bridge factory | `CertManager`, `NitroValidator` | L1 | Verify Nitro attestations against the AWS root CA |
| Bridge factory | `TeeRegistry` | L1 | Registers enclaves that run its one PCR0 |
| Bridge factory | Refund verifiers (×3) | L1 | Honk verifiers for the frozen-notes, frozen-deposits and unprocessed-deposit circuits |
| Bridge factory | `PortalFactory` | L1 | Deploys the portals. Only its owner can call it. |
| Bridge | `OxidePortal` | L1 | Escrow, deposits, withdrawals, freeze and refunds for one token |
| Bridge | `OxideToken` | L2 | The private token. Its address commits to the portal. |
| Bridge | `ProverSubsidy` | L1 | Optional subsidy for each prover tip claim. Its owner sets and funds it. |
| Bridge | `FirstProverProofSubmitter` | L1 | Submits epoch proofs and rejects a partial proof that is already late |
| Fleet | Enclave hosts, registrar, router | AWS | Run and register the enclaves of the factory's image |

## Portal parameters

The portal has no owner, and its parameters never change:

| Parameter | |
| --- | --- |
| Underlying | The one ERC-20 that this portal holds. See [requirements](/supported-assets#what-a-token-needs). |
| L2 token | The `OxideToken` paired with this portal. The factory owner chooses it. |
| Registry, rollup version | The portal reads its rollup, inbox and outbox from Aztec's registry at construction |
| `TeeRegistry` | Fixes the accepted enclave image |
| Refund verifiers | One for each refund flow |
| `TX_AMOUNT_CAP` | Cap on each deposit, withdrawal and refund. It must equal the L2 token's `max_note_amount`. |
| `GLOBAL_LIMIT`, `RATE` | Deposit rate limit: a bucket of `GLOBAL_LIMIT` that refills at `RATE` per second |

The factory deploys each portal with `CREATE2` and a fixed salt, so it can make one portal for each underlying token and set of caps.

## Lifecycle

<OxFlow
  :lanes="[
    { items: [
      { label: 'Live', detail: 'Deposits, withdrawals and prover claims', tone: 'contract' },
      { via: 'freeze(), once Aztec names a new canonical rollup', label: 'Frozen', detail: 'Withdrawals up to the freeze checkpoint, and refunds', tone: 'escrow' },
    ] },
  ]"
/>

A portal is live from construction. Anyone can freeze it after Aztec's registry names a different canonical rollup, and a freeze is permanent. No other freeze exists. See [Freeze and recovery](./freeze).

Next: [Deploy](./deploy).
