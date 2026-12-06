# Freeze and recovery

A freeze is the portal's exit when Aztec moves to a new rollup. It is one-shot and permanent.

## When a portal freezes

Anyone can call `freeze()` once Aztec's registry names a canonical rollup other than the portal's rollup. No other freeze exists, because the portal has no owner. Users then withdraw from the old portal and deposit into a portal for the new rollup.

The old rollup can keep running, but the portal ignores L2 state after the freeze checkpoint.

## What a freeze does

Only proven data cannot be pruned. The portal therefore records the old rollup's last proven checkpoint:

- the checkpoint number
- the epoch that contains it
- its archive root (`$freezeArchive`)
- how many of that epoch's checkpoints proofs covered at the freeze

This archive is the trust anchor of every refund. Deposits close at once.

## Recovery paths

| Situation | Path | Proof |
| --- | --- | --- |
| A withdrawal initiated at or before the freeze checkpoint | The normal `withdraw` | The usual outbox proof and co-signature. Later checkpoints and epochs are rejected. |
| Unspent notes | `refundFrozenNotes` | Noir proof: the notes are in the frozen note hash tree and their nullifiers are not in the frozen nullifier tree. The enclave checks that each note was created by the rules. Up to 20 notes for each proof. |
| A deposit that reached L2 and was not spent | `refundFrozenDeposits` | Noir proof: the message is in the frozen L1 to L2 tree and its nullifier is not in the frozen nullifier tree. Up to 5 deposits of one recipient for each proof. |
| A deposit still in the L1 inbox | `refundUnprocessedDeposit` | The portal checks its own record of the deposit. A Noir proof shows that the message's leaf index is at or after the next free leaf of the frozen tip's L1 to L2 message tree, so L2 never took the message in. |

A withdrawal initiated after the freeze checkpoint is not in the frozen archive. Its notes are still unspent there, so the user refunds them as frozen notes.

Each refund also needs:

- An enclave co-signature over the same public inputs, so a circuit bug alone cannot drain the portal.
- The owner's migration signature over `H(executor, userPayloadHash)`. Leaked note or deposit data is not enough to take the tokens, and whoever submits the refund cannot redirect it.

An account whose address commits to a passkey set signs with any passkey of the set (WebAuthn over P-256). Any other account signs with its master fallback key (Schnorr over Grumpkin).

The portal takes its own address and the frozen archive root as public inputs. Because of this, a proof made for another portal cannot drain this one. The two deposit refunds share one set of spent nullifiers, so a deposit cannot be refunded through both. Each refund pays the full amount to the executor that it names.

The [SDK](/sdk/refunds) builds and submits each refund.

## Reading the frozen chain

Each refund reads the L2 chain at the freeze checkpoint. After the freeze the rollup can stop, and nobody will keep an archival node of a dead rollup running for as long as users have tokens to recover.

The snapshot service (`@oxide/snapshot-service`) does this task. While an archival node is still reachable, a user captures the chain into a local directory:

```sh
snapshot-service capture --node-url https://<aztec-node> --l1-rpc https://<ethereum-rpc> --data-dir ./snapshot
snapshot-service serve --data-dir ./snapshot --port 8080
```

The snapshot answers the node's JSON-RPC read API, so the recovery tools use its URL as a node URL. A wallet can also sync its private state from it. A copied snapshot can be checked against L1 before use:

```sh
snapshot-service verify --data-dir ./snapshot --l1-rpc https://<ethereum-rpc> --portal 0x<portal>
```

`verify` replays each block, checks that each named portal is frozen, and checks that the snapshot holds the portal's freeze checkpoint with the portal's `$freezeArchive`.
