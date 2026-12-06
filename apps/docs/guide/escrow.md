# Escrow and token custody

Every Oxide token on Aztec is backed one to one by the ERC-20 locked in that deployment's `OxidePortal`. This page covers where tokens sit at each stage, what can move them out, and what stops anything else from doing so.

## Where tokens sit

<OxFlow
  :lanes="[
    { title: 'Tokens in', items: [
      { label: 'Sender', tone: 'actor' },
      { via: 'transfer', label: 'SIPA', detail: 'Stealth deposit address', tag: 'Ethereum', tone: 'contract' },
      { via: 'sweep, fee to relayer', label: 'Reward Pool', detail: 'Forwards in the same tx', tag: 'Ethereum', tone: 'contract' },
      { via: 'deposit(amount - fee)', label: 'OxidePortal', detail: 'Escrow for every token on Aztec', tag: 'Escrow', tone: 'escrow' },
    ] },
    { title: 'Tokens out', items: [
      { label: 'OxidePortal', detail: 'Verifies proof + enclave co-signature', tag: 'Escrow', tone: 'escrow' },
      { via: 'amount - tips', label: 'L1 recipient', detail: 'Plain ERC-20 transfer', tone: 'actor' },
    ] },
    { title: 'Tips and subsidies', items: [
      { label: 'OxidePortal', detail: 'Tips held back from the payout', tag: 'Escrow', tone: 'escrow' },
      { via: 'release(tips)', label: 'Reward Pool', tag: 'Ethereum', tone: 'contract' },
      { via: 'tips + subsidy', label: 'Processor or prover', detail: 'Subsidy paid by the subsidy manager', tone: 'actor' },
    ] },
  ]"
  caption="A direct deposit skips the SIPA and Pool: the sender calls OxidePortal.deposit itself."
/>

| Holder | Holds | Until |
| --- | --- | --- |
| SIPA | A sender's payment to a stealth address | A relayer sweeps it, or the recipient recovers it with the SIPA's recovery key |
| **OxidePortal** | Every deposited token: the backing for all L2 notes, unclaimed deposits, withdrawals not yet finalised on L1, and tips not yet paid out | A verified withdrawal, refund or tip release |
| Subsidy managers | Subsidy budgets funded by the deployer | Paid to relayers and provers per operation, capped |

The Reward Pool holds no user tokens between transactions. It forwards each swept deposit into the portal and pays out released tips within the same transaction.

## The escrow invariant

At any moment the portal's balance of `UNDERLYING` covers:

```text
portal balance  =  Σ deposits
                 - Σ net payouts (withdrawals and refunds, after tips)
                 - Σ tips released to processors and provers

               ≥  L2 note supply
                 + deposits not yet claimed on L2
                 + withdrawals burned on L2 but not finalised on L1
                 + tips accrued but not yet claimed
```

The enclave enforces the L2 side: every operation it signs conserves value, so L2 supply can only grow through claimed deposits and only shrink through burns. The portal enforces the L1 side: tokens only leave through the paths below, each tied to a burn, a proof or a verified tip.

## How tokens enter

**Direct deposit.** `deposit(recipientHash, amount)` pulls exactly `amount` from the caller into the portal and posts one L1 to L2 message for that amount. Deposits are subject to the [caps](#caps-and-limits) and close for good when the portal freezes.

**Stealth deposit.** The sender transfers to a SIPA. When a relayer sweeps it, the Pool takes the flat deposit fee from the swept balance and pays it to the relayer, then deposits the rest into the portal. A subsidy, if any, comes from the subsidy manager, never from the user's deposit or the escrow.

The portal credits the amount it was asked to pull, not the balance change. That's why [fee-on-transfer and rebasing tokens aren't supported](/supported-assets#what-a-token-needs).

## How tokens leave

Only withdrawals, refunds and tips move tokens out of the portal.

### 1. Withdrawals

`withdraw` (direct) or `Pool.processWithdrawals` (tipped) releases `amount - processorTip - proverTip` to `l1Recipient` once:

- the L2 to L1 message is in the rollup's outbox for a proven checkpoint,
- a registered enclave co-signed it against that proven archive root,
- its `withdrawalId` hasn't been used.

The outbox marks the message consumed, and the portal separately marks `withdrawalId` spent, so neither a duplicate outbox leaf nor a replayed signature can pay twice.

### 2. Refunds after a freeze

The three proof-based refunds (frozen notes, frozen deposits, unprocessed deposits) release `amount - processorTip` against the frozen snapshot. Each needs a Noir proof, an enclave co-signature over the same public inputs and the owner's authorisation signature. Spent refund nullifiers are recorded on the portal, so nothing is refunded twice.

`refundWithdrawal` pays out a withdrawal burned in the freeze epoch. It works like a normal withdrawal, with an outbox proof against the frozen boundary and an enclave co-signature bound to the frozen archive, and uses the same `withdrawalId` replay protection. See [Freeze and recovery](/portal/freeze).

### 3. Tips

Tips are carved out of the user's own amount. They never come from other users' deposits:

- **Processor tip.** Retained by the portal when a withdrawal or refund is finalised through the Pool, and released to the processor in the same transaction. Direct calls must set it to zero.
- **Prover tip.** Withheld from the recipient's payout by any route, direct or tipped. The prover whose proof first covered the withdrawal's checkpoint claims it through the Pool, once the message is in a proven outbox root and whether or not the withdrawal has been finalised yet. Each claim is checked against the enclave's signature for that withdrawal and recorded per `withdrawalId`, so it can't repeat. Until claimed, it stays in escrow.

Only the Pool can call the portal's `release`, and it only releases the tip totals the portal itself reported for operations it just verified.

### 4. Nothing else

There is no owner withdrawal, no admin sweep and no upgrade path. The portal and Pool aren't upgradeable. The portal owner can only approve enclave images, bind the L2 token once and force a freeze, and those powers disappear when ownership is renounced. The Pool owner can only register a portal for a token that doesn't have one yet.

## Caps and limits

The escrow limits how fast and how much can move, which bounds the damage from an undiscovered bug:

| Limit | Enforced by | Effect |
| --- | --- | --- |
| Per-transaction cap (2,500 tokens at 18 decimals) | Portal, L2 token, enclave | No single deposit, note, withdrawal or refund can exceed it |
| Global deposit bucket (`GLOBAL_LIMIT`, refilled at `RATE`/s) | Portal | Caps total deposits over time, and with them the size of the escrow |
| `u128` amounts | Portal, L2 token | Larger deposits revert |

## What it takes to drain the escrow

To take tokens out of the portal without a matching burn, an attacker has to:

1. **Forge L2 state**, for example by exploiting a bug in Aztec's private circuits to mint notes or fake a withdrawal message, **and**
2. **Get an enclave to sign it**, which means breaking the enclave code, the Nitro hardware or the attestation chain, since every honest enclave re-checks value conservation and signer history, **and**
3. **Get it past the portal**, which only accepts co-signatures bound to a proven archive root and recovered to a registered enclave.

Breaking Aztec alone gives an attacker unsigned notes no enclave will spend. Breaking one enclave alone gives signatures over L2 state that doesn't exist, which the portal rejects because it checks the outbox and proven roots independently. See the [trust model](./trust-model).
