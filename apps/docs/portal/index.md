# Deploy a portal

A portal deployment is the set of contracts and enclave images that bridge one ERC-20 to one Aztec rollup version. You deploy a new one to bridge a new asset, or to move to a new rollup.

## What a deployment contains

| Component | Layer | Deployed | Notes |
| --- | --- | --- | --- |
| `CertManager`, `NitroValidator` | L1 | Once per environment | Verify Nitro attestations against the AWS root CA. Shared by every portal. |
| ERC-20 | L1 | Existing token, or a `TestERC20` on test networks | The portal's `UNDERLYING` |
| Refund verifiers (×3) | L1 | Per portal | Honk verifiers for the frozen-notes, frozen-deposit and unprocessed-deposit circuits |
| `Pool` | L1 | Per portal | Reward Pool for tipped deposits, withdrawals and prover claims |
| `OxidePortal` | L1 | Per portal | Escrow, deposit, withdraw, enclave registry, freeze and refunds |
| `SubsidyManager`, `WithdrawalSubsidyManager` | L1 | Per portal | Optional relayer subsidies |
| `OxideToken` | L2 | Per portal | Bound to the portal at construction |
| Enclave image | AWS Nitro | Per portal | Portal, L2 token, chain ID and rollup version baked into PCR0 |

## Portal parameters

| Parameter | Mutable | |
| --- | --- | --- |
| Owner | Until renounced | Approves PCR0s, initialises the portal, can force a freeze |
| Underlying | No | The one ERC-20 this portal escrows. See [requirements](/supported-assets#what-a-token-needs). |
| Registry, rollup version | No | The portal resolves its rollup, inbox and outbox from Aztec's registry at construction |
| Refund verifiers | No | |
| Cert manager, Nitro validator | No | |
| Pool | No | The only caller allowed to submit tipped operations |
| `RATE`, `GLOBAL_LIMIT` | No | Deposit rate limit: a bucket of `GLOBAL_LIMIT` that refills at `RATE` tokens per second. With `RATE = 0` the bucket never refills, so set `GLOBAL_LIMIT` to the lifetime deposit ceiling you want. |
| L2 token | Set once, by `initialize` | |
| Approved PCR0s | Append-only, owner only | |

The per-transaction cap is a protocol constant, not a parameter. See [Supported assets](/supported-assets#limits).

## Lifecycle

<OxFlow
  :lanes="[
    { items: [
      { label: 'Deployed', detail: 'Owner set, not yet bound to L2', tone: 'neutral' },
      { via: 'initialize(l2Token)', label: 'Live', detail: 'Deposits open, owner active', tone: 'contract' },
      { via: 'renounceOwnership()', label: 'Locked', detail: 'Owner renounced', tone: 'contract' },
      { via: 'freeze()', label: 'Frozen', detail: 'Refunds only, permanent', tone: 'escrow' },
    ] },
  ]"
/>

- **Live.** The owner can approve PCR0s and force a freeze. Anyone can register an enclave with an approved PCR0.
- **Locked.** Ownership is renounced. The approved PCR0 set is final, and enclaves built from those PCR0s can still register.
- **Frozen.** Deposits are closed and the refund paths are open. Permanent. While the portal is Live, the owner can freeze it at any time. In either state, anyone can freeze it once Aztec's registry points at a new canonical rollup.

Next: [Step by step](./deploy).
