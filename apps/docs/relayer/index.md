# How relayers work

A relayer is permissionless software that sends the L1 transactions users would rather not send themselves. It does two jobs:

- **Deposits.** It sweeps tokens that senders paid to a stealth deposit address (a SIPA) into the portal, which forwards them to Aztec.
- **Withdrawals.** Once a withdrawal's L2 epoch is proven, it gets an enclave co-signature and finishes the withdrawal on L1.

Users pay for this with tips carried inside the operation itself. Optional subsidy managers top the tips up so small operations still get processed.

A relayer has no special role in the protocol. It reads public logs, public contracts and an enclave endpoint, exactly as any user could, and every transaction it sends would also succeed if a user sent it. A relayer can't redirect tokens: recipients, amounts and tips are fixed by the user and checked by the portal. The worst a relayer can do is not show up, and then anyone else, including the user, can finish the job.

<OxFlow
  :lanes="[
    { title: 'Deposits', items: [
      { label: 'SIPA broadcaster', detail: 'Publishes new deposit addresses', tag: 'Aztec', tone: 'aztec' },
      { via: 'new SIPA', label: 'Relayer', detail: 'Watches transfers to known SIPAs', tone: 'actor' },
      { via: 'deploy + sweep', label: 'SIPA', tag: 'Ethereum', tone: 'contract' },
      { via: 'amount - fee', label: 'Reward Pool', detail: 'Pays the fee + subsidy to the relayer', tag: 'Ethereum', tone: 'contract' },
      { via: 'deposit()', label: 'OxidePortal', tag: 'Escrow', tone: 'escrow' },
    ] },
    { title: 'Withdrawals', items: [
      { label: 'OxideToken', detail: 'Publishes each withdrawal', tag: 'Aztec', tone: 'aztec' },
      { via: 'once proven', label: 'Relayer', detail: 'Builds the finalisation witness', tone: 'actor' },
      { via: 'finalisation request', label: 'Enclave', detail: 'Returns the L1 co-signature', tag: 'AWS Nitro', tone: 'enclave' },
      { via: 'processWithdrawals', label: 'Reward Pool', detail: 'Pays tips + subsidy to the relayer', tag: 'Ethereum', tone: 'contract' },
      { via: 'withdraw', label: 'OxidePortal', detail: 'Pays the recipient', tag: 'Escrow', tone: 'escrow' },
    ] },
  ]"
/>

## Deposits

Senders pay to a SIPA (Segregated Incoming Payment Address): a counterfactual L1 address that a name such as `alice.zk.money` resolves to. The SIPA is a `create2` address derived from the recipient's hidden `recipientHash`, so L1 observers can't link it to the Aztec recipient. The sender only sends a normal ERC-20 transfer. Nobody has deployed a contract there yet.

The relayer turns that transfer into a portal deposit:

1. **Discover.** The resolver publishes each new SIPA's construction data (`recipientHash`, recovery address, deposit pool, deposit fee store) as a log on the L2 SIPA broadcaster. The relayer reads those logs, checks the deposit pool belongs to a resolver it serves, recomputes the `create2` address and remembers the SIPA.
2. **Watch.** It watches ERC-20 `Transfer` logs for transfers to known SIPAs and checks balances, so a top-up wakes a SIPA that was previously skipped.
3. **Price.** The reward is the flat deposit fee fixed by the SIPA's fee store plus a subsidy from the subsidy manager the relayer chose. The relayer compares it with the simulated gas cost.
4. **Sweep.** If it's profitable, the relayer deploys the SIPA and sweeps it in one Multicall3 transaction. The sweep pays the reward to the relayer and forwards the rest through the deposit pool into `OxidePortal.deposit`.

The recipient's wallet later finds the deposit from the SIPA's `Sweep` event and claims it on L2.

## Withdrawals

A user who sets a `processorTip` doesn't need to touch L1:

1. **Discover.** Every Oxide withdrawal publishes a log with `(recipient, amount, processorTip, proverTip, randomness)` and the enclave's L2 withdrawal signature. The relayer streams L2 blocks and decodes these logs.
2. **Wait.** It waits until the burn's checkpoint is proven on L1.
3. **Co-sign.** It builds the finalisation witness from public L2 data and asks an enclave for the L1 co-signature. It checks that the signature recovers to an enclave registered on the portal with an approved PCR0, and that it covers the expected message.
4. **Batch and submit.** It batches withdrawals for the same portal and calls `Pool.processWithdrawalsAllowingSkip`, which skips entries another relayer already finished. The portal pays each recipient `amount - processorTip - proverTip` and keeps the tips in escrow for the Pool to pay out.

### Prover tips

`proverTip` rewards whoever first submits the epoch proof that makes the withdrawal consumable. With `--prover-node-url` set, the relayer can also ask a prover node for an early partial-epoch proof when the prover tips waiting on it make that worthwhile, and claim the prover reward.

### After a freeze

When a portal is frozen, withdrawals from the freeze epoch can't use `withdraw` any more. The relayer notices the freeze and routes them through `refundWithdrawal` instead, with the extra outbox proof against the frozen boundary and a co-signature bound to the frozen archive. Discovery, rewards and batching are unchanged.

The other three refund paths (frozen notes, frozen deposits, unprocessed deposits) need private data only the user holds, so a relayer can't discover them from chain data. Users submit those themselves. See [Freeze and recovery](/portal/freeze).

## Profitability

Rewards are paid in the token being bridged.

```text
deposit reward    = depositFee + depositSubsidy
withdrawal reward = Σ (processorTip + processorSubsidy)
profit            = reward - gasLimit × maxFeePerGas × safetyMultiplier
```

The relayer submits when profit is at least `--min-profit`, and passes a minimum per-withdrawal reward to the Pool so stale or underpaying entries are skipped rather than reverting the batch. Gas is estimated from a fresh simulation just before broadcast.

Subsidy managers are ordinary contracts bound to a portal, funded in the bridged token. They exist so relaying stays profitable when gas is expensive. Both price the ETH gas cost in the token through a Chainlink ETH/USD feed, treating the token as USD-pegged. The deposit subsidy manager guarantees a minimum profit for a sweep. The withdrawal subsidy manager tops each withdrawal and early prover claim up to a fixed profit above its share of the batch's gas cost. Every subsidy is capped per operation. Each relayer chooses which managers to use.

## Races

All relayer work is permissionless, so relayers race. That is safe by design:

- A SIPA can only be swept once per balance, and a withdrawal can only be finalised once (`withdrawalId` replay protection).
- The relayer simulates immediately before broadcast and treats "already deployed", "already swept" and "zero balance" as terminal skips.
- Withdrawal batches use `processWithdrawalsAllowingSkip`, so one stale entry doesn't revert the batch.

Losing a race costs at most the gas of a reverted or skipped transaction.

Ready to run one? See [Run a relayer](./run).
