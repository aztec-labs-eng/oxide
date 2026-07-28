# Recovery kit

A library providing the helpers needed to recover funds when services are unavailable (wallet, TEE, resolver, relayers, sequencer) or after the portal is frozen.

It can be wrapped in a web app or CLI. No PXE, (L2) wallet, or live node is required, but it does expect a snapshot service and a keystore for every operation except unswept deposits, plus an L1 RPC or a funded wallet when the operation interacts with L1.

## Where funds get stuck

Funds move through a pipeline: `SIPA (L1 ERC20) → portal escrow + L1→L2 message → absorbed message (unclaimed) → notes → withdrawal burn → L1`. A service outage stalls one stage; a freeze closes the forward path at every stage. Each cell below is the way out.

| Funds are                                  | Stuck because                                                                                                                                          | Before freeze                                                                                            | After freeze                                                                                                                     |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| At the SIPA, unswept                       | Relayers not picking it up (none running, or the reward can't cover the gas cost)                                                                      | `sipa.recover` on L1, or self-sweep on L1                                                                | `sipa.recover` on L1 (the deposit is closed)                                                                                     |
| At the SIPA, unsweepable                   | Balance over the per-tx cap, balance at or below the fee, funds landing on an already-swept non-resweepable SIPA, or a token the Pool has no route for | `sipa.recover` on L1; a below-fee balance can instead be topped up and swept                             | `sipa.recover` on L1                                                                                                             |
| At the SIPA address, wrong chain           | Sender paid the SIPA's address on a chain where the registry / SIPA implementation are not deployed                                                    | Reproduce the registry at the same address on that chain, then deploy the SIPA and `sipa.recover`        | Same (the freeze is irrelevant on the other chain)                                                                               |
| At the SIPA, location unknown              | Resolver failed to share the salt                                                                                                                      | Locate by brute-forcing `(day, nonce)`, then apply the rows above                                        | Same; the refund flows below also need the salt, so brute force is their entry point too                                         |
| Portal escrow, message never absorbed      | Sequencer stops producing blocks, or no checkpoint gets proven again                                                                                   | No exit — the freeze is the only way out: call freeze once the rollup is no longer canonical             | Unprocessed deposit refund: emit a refund bundle for relayers, or self-submit to L1                                              |
| Message absorbed, never claimed            | Wallet / app / TEE unavailable                                                                                                                         | Claim on L2 (needs a live L2 and a TEE)                                                                  | Frozen deposit refund: emit a refund bundle for relayers, or self-submit to L1                                                   |
| Notes                                      | Wallet / app / TEE unavailable                                                                                                                         | Initiate withdrawals for all spendable notes (needs a live L2 and a TEE), then apply the withdrawal flow | Frozen notes refund: emit a refund bundle for relayers, or self-submit to L1                                                     |
| Notes received after the freeze checkpoint | Post-freeze L2 activity is not covered by the frozen archive                                                                                           | —                                                                                                        | Unrecoverable for the receiver; the sender recovers their spent inputs via frozen notes refund and settles out of band           |
| Withdrawal burned, not finalized on L1     | Relayers not picking it up (none running, or the tip is too small)                                                                                     | Self-withdraw on L1                                                                                      | Burn checkpoint ≤ freeze checkpoint: self-withdraw on L1. Later burns are void — recover the input notes via frozen notes refund |

### What each exit needs

- **Salt** (`shared_secret_salt`): from the SIPA note, or brute-forced from `(day, nonce)` with the user's stealth key. Needed by every deposit-side flow.
- **Amount + inbox index**: both are part of the deposit message preimage. The SIPA note carries neither — recover them from the SIPA's `Sweep` events (or the portal's `Deposit` events) on L1.
- **Keys**: the L2 address preimage keys (refund authorization + nullifier), and the stealth secp256k1 key registered at resolution time — rotated keys must be kept.
- **TEE co-signature**: every exit needs a live TEE except the pure-L1 SIPA recoveries. `registerTee` stays open after the freeze, so anyone can deploy and register an enclave — but only with an approved PCR0 image.
- **Live L2 + fees**: the before-freeze L2 exits (claim, initiate withdrawal) need a sequencer producing blocks, and proven checkpoints for L1 finalization, plus a tx fee paid through an FPC. The wallet or app normally picks the FPC; the kit must accept a user-specified one that is still operational.
- **Snapshot**: served through a subset of the node interface, pinned at the frozen block. Concretely:
  - `WorldState` at the frozen block — all five trees serve witnesses: archive (anchor / block-hash membership, used by every flow), note hash (frozen notes), nullifier (low-leaf non-membership for non-claim / non-spend), L1→L2 message (frozen deposit), and public data (the TEE signer-approval witness at withdrawal finalization).
  - `BlockStore` — headers and checkpoint metadata up to the frozen block, indexed tx effects and receipts, and full block bodies for two uses only: private logs of all blocks for note / SIPA-note discovery, and the burn tx's block plus the preceding blocks of the same checkpoint for the withdrawal-finalization hints.
- **L1 gas**: for self-submission when relayers are not available.

## Tasks

### Highest priority (by Aug 7)

Wallet / app / TEE still available; relayers are not.

- Helper scripts to:
  - find unswept deposits
  - execute `sipa.recover`
  - execute a self-sweep
    - check the per-tx cap and the rate-limit bucket
  - find pending withdrawals
  - finalize a withdrawal on L1
- Keystore
  - holds the L2 address preimage keys and the stealth secp256k1 key
  - signs refund authorizations and `sipa.recover` messages
- General-purpose recovery HTML: a single self-contained static bundle handling all recovery routes.
  - Config-driven: takes `chainId` + a few root addresses (portal, registry) and default service endpoints (L1 RPC, snapshot URL, TEE, FPC) via mount API, URL params, or manual form entry; derives the rest (rollup version, token, pools, fee stores) from L1. Every config value stays user-overridable in the form.
  - Pluggable keystore providers.
  - Pluggable L1 submission channel: all L1 writes go through an injected `sendTransaction(to, data)`.
  - Reproducible, checksummed build, archived like the snapshot (release artifact / IPFS pin) — the page must survive the services it replaces.
- (zk.money) Deployment of the general recovery HTML — the same bundle plus:
  - a config pinning zk.money's chain id, portal, registry, and default service endpoints
  - a passkey keystore provider (RP-ID-bound to zk.money, hence the serving trick below)
  - a `sendTransaction` provider signing with the master-secret-derived bootstrap EOA (needs gas funding), or any injected EIP-1193 wallet
  - README for tricking Chrome into serving the recovery kit at zk.money.com

### High priority (by Aug 21)

Live L2 if the portal is not frozen; everything else is unavailable.

- Helper scripts to:
  - find pending deposits (either unprocessed or frozen)
  - find spendable notes
  - construct a Noir proof, then emit a refund bundle for relayers or self-submit to L1
    - Refund batch splitting: verify the portal's per-tx cap behavior on frozen-notes refunds and split notes across submissions when needed.
    - Rebuild the L1 inbox tree from L1 events for the unprocessed-deposit membership proof.
  - initiate withdrawals for all spendable notes
- Snapshot service
  - download the snapshot pinned at freeze time and verify against L1
  - populate a DB with the downloaded snapshot
  - server: serves the snapshot over HTTP
  - client: query from a DB or from a remote server
- README for:
  - how to deploy a TEE
  - the snapshot service
    - archival guidance: pinning/mirroring the snapshot after a freeze
    - how to run a local snapshot service for your own recovery kit
- Extended UI for the recovery HTML

### Low priority

User error from bypassing the app. Misbehaved resolver. Stuck rollup.

- Helper scripts to:
  - detect stuck deposits (over-cap balances, below-fee balances, funded already-swept non-resweepable SIPAs, unroutable tokens)
  - brute-force deposit discovery
  - confirm rollup is not canonical and freeze the portal

### Lowest priority

- Per-chain deployment awareness: record how the registry was deployed and on which chains its address can be reproduced, for wrong-chain recovery.
- Handle key / registry rotations: every deposit binds to one registry snapshot of the user's `(stealth key, L2 account)` and the resolver's `(stealth key, deposit pool, fee store)`, both are updatable via the registry. Ensure the users can run with historical values.
- Direct (non-SIPA) deposit recovery: bring-your-own `(salt, recipient, amount, inbox index)` refund entry points and `Deposit` event scanning by commitment.
- Gasless L1 recovery beyond refunds: export `sipa.recover` / self-withdraw signatures for third-party submission when the user holds no L1 ETH.
