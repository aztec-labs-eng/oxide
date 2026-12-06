# Freeze and recovery

Freezing is the portal's exit. It is one-shot and permanent.

## When a portal freezes

- **Rollup upgrade.** Once Aztec's registry points at a new canonical rollup, anyone can call `freeze()`. Users then withdraw from the old portal and deposit into a portal for the new rollup.
- **Emergency.** While ownership is held, the owner can freeze at any time, for example if a mint or transfer bug is found. After `renounceOwnership` this path is gone.

## What freezing does

The portal snapshots the old rollup's last proven checkpoint:

- checkpoint number
- the epoch containing it
- its archive root (`$freezeArchive`)
- the epoch's outbox root accumulated up to that checkpoint

Only proven data can't be pruned, so this snapshot becomes the trust anchor for every refund. Deposits close immediately.

## Recovery paths

| Situation | Path | Proof |
| --- | --- | --- |
| Withdrawal from an epoch before the freeze epoch | Normal `withdraw` | None extra: the epoch was already proven |
| Withdrawal from the freeze epoch, not yet finalised | `refundWithdrawal` | Outbox membership under the frozen boundary, plus enclave co-signature on the frozen archive |
| Unspent notes | `refundFrozenNotes` | Noir proof: notes in the frozen note hash tree, nullifiers absent. Enclave re-checks validity. Up to 10 notes per proof. |
| Deposit absorbed on L2, never claimed | `refundFrozenDeposit` | Noir proof: message in the frozen L1 to L2 tree, claim nullifier absent |
| Deposit still in the L1 inbox | `refundUnprocessedDeposit` | Inbox membership checked in Solidity, plus a Noir proof that the message is beyond the frozen tip's last consumed index |

Withdrawals from epochs after the freeze epoch revert.

Every proof-based refund also needs:

- **An enclave co-signature** over the same public inputs, so a circuit bug alone can't drain the portal.
- **The owner's authorisation**: a signature from the owner's tagging key over `(message, l1Recipient, processorTip)`. Leaked note or deposit data isn't enough to claim it, and a third party submitting it can't redirect it or inflate the tip.

The portal pins its own address and the frozen archive root as public inputs, so a proof built against another portal can't drain this one. Deposit refunds share one spent-nullifier set, so a deposit can't be refunded through both paths.

The [SDK](/sdk/refunds) builds and submits all of these. A refund with a non-zero `processorTip` can be handed to anyone to submit through the Reward Pool.
