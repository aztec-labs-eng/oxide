# Escrow and custody

Each Oxide token on Aztec is backed one to one by the ERC-20 that its `OxidePortal` holds. This page shows where the tokens are at each stage and which calls can move them out of the portal.

## Where tokens are

<OxFlow
  :lanes="[
    { title: 'Tokens in', items: [
      { label: 'Depositor', detail: 'An account, a contract or a zk.money deposit address', tone: 'actor' },
      { via: 'deposit()', label: 'OxidePortal', detail: 'Holds the backing of every L2 note', tag: 'Escrow', tone: 'escrow' },
    ] },
    { title: 'Tokens out', items: [
      { label: 'OxidePortal', detail: 'Checks the outbox and an enclave co-signature', tag: 'Escrow', tone: 'escrow' },
      { via: 'amount - proverTip', label: 'Executor', detail: 'Named in the withdrawal message', tag: 'Ethereum', tone: 'contract' },
      { via: 'per user payload', label: 'Recipient', tone: 'actor' },
    ] },
    { title: 'Prover tips', items: [
      { label: 'OxidePortal', detail: 'Keeps each proverTip at finalization', tag: 'Escrow', tone: 'escrow' },
      { via: 'claimProverTips', label: 'First prover', detail: 'Also gets the ProverSubsidy, if funded', tone: 'actor' },
    ] },
  ]"
  caption="A refund after a freeze also pays an executor. A refund has no prover tip."
/>

| Holder | Holds | Until |
| --- | --- | --- |
| `OxidePortal` | Every deposited token: the backing of all L2 notes, of deposits not yet spent on L2, of withdrawals not yet finalized, and of prover tips not yet claimed | A finalized withdrawal, a refund or a prover tip claim |
| Executor | The tokens of one withdrawal or refund | The end of its `execute` call. The executor's code decides where the tokens go. |
| `ProverSubsidy` | A budget that its owner funds. It holds no user tokens. | A prover tip claim, or a `defund` by its owner |

## The escrow invariant

```text
portal balance  =  Σ deposits
                 - Σ amounts paid to executors
                 - Σ prover tips claimed

               ≥  L2 note supply
                 + deposits not yet spent on L2
                 + withdrawals initiated on L2 and not finalized on L1
                 + prover tips not yet claimed
```

The enclave enforces the L2 side. Each operation that it signs conserves value, so L2 supply grows only when a deposit is spent and falls only when a withdrawal is initiated. The portal enforces the L1 side. Tokens leave only through the calls below, and each call needs an outbox message or a proof against the frozen archive, plus an enclave signature.

## How tokens enter

`deposit(recipientCommitment, amount)` pulls `amount` from the caller and sends one L1 to L2 message for that amount. Each deposit counts against the portal's [caps](#caps). Deposits close when the portal freezes.

The portal credits the amount that it asked to pull. It does not measure the change in its balance. Because of this, [fee-on-transfer and rebasing tokens are not supported](/supported-assets#what-a-token-needs).

## How tokens leave

Three kinds of call move tokens out of the portal.

### Withdrawals

`withdraw` sends `amount - proverTip` to the executor that the message names, and then calls the executor. It does this only when:

- the L2 to L1 message is in the outbox of a proven checkpoint,
- a registered enclave co-signed the withdrawal against that checkpoint's archive root,
- nobody used its `withdrawalId` before.

The outbox marks the message consumed, and the portal marks the `withdrawalId` spent. Because of this, a duplicate outbox leaf and a replayed signature cannot pay twice. If the executor reverts, the whole call reverts and the withdrawal stays pending.

### Refunds after a freeze

There are three refund flows depending on the state the refunded funds are in: frozen notes, frozen deposits, unprocessed deposit.
For each of these there is a custom Noir circuit.
Upon a refund a proof is generated against a frozen archive and an enclave co-signature is obtained over the same public inputs.
The portal verifies the public inputs against known state, it verifies the proof and the TEE signature and it records each refund nullifier, so it refunds nothing twice.
Once these checks are satisfied the funds are released.
See [Freeze and recovery](/portal/freeze).

### Prover tips

The user sets `proverTip` at initiation. It is part of `amount`, so it comes from the user's own tokens. The portal keeps it when the withdrawal finalizes. `claimProverTips` pays it to the first prover of the checkpoint that holds the message: the rollup records that prover, and the portal pays only that address. A claim also needs the enclave's finalization signature for the withdrawal, and the portal records each claim by `withdrawalId`, so a tip is paid once.

In the same call the portal asks a `ProverSubsidy` to pay a subsidy for each claim. The subsidy is the owner's money, capped by the contract's balance. It does not come from the escrow.

### No other way out

The portal has no owner, no admin withdrawal and no upgrade path. Its parameters are fixed at construction. The `PortalFactory` owner can deploy new portals but cannot change or drain an existing one.

## Caps

The caps limit how fast and how much can move, which bounds the damage from an unknown bug. Each portal sets them at construction. See [Supported assets](/supported-assets) for the mainnet values.

| Limit | Enforced by | Applies to |
| --- | --- | --- |
| `TX_AMOUNT_CAP` | Portal | Each deposit, withdrawal and refund |
| `max_note_amount` (equal to `TX_AMOUNT_CAP`) | L2 token | Each transfer, withdrawal and change note. Because of this, every note can leave in one withdrawal or refund. |
| `GLOBAL_LIMIT` bucket, refilled at `RATE` per second | Portal | Deposits |
| `u128` amounts | Portal, L2 token | Larger deposits revert |
