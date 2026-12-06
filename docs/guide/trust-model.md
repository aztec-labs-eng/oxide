# Trust model

## What Oxide assumes

**Aztec's public side is honest.** Sequencing, public execution, tree updates and block building are enforced by the committee and the L1 rollup contract. Oxide treats these parts of L2 state as safe:

- the L1 to L2 message tree, which only L1 can write
- the public data tree, which only public functions can write
- the archive tree, including the transaction effects in each block
- the nullifier tree's uniqueness rules

**Aztec's private side may be broken.** Oxide assumes an attacker can produce any private kernel output they like. Every check that matters is therefore repeated by the enclave.

**AWS Nitro works as advertised.** The Nitro root certificate and hardware attestation are trusted. An enclave is honest as long as its measured code (PCR0) matches an allow-listed image.

**Enclave operators are untrusted.** The EC2 host only sees ciphertext and a single plaintext attestation request.

## What the enclave guarantees

- Every note it signs is backed by notes or deposits of equal value.
- Every input note was itself signed by a registered enclave, and its creating transaction met its validity conditions.
- No note or withdrawal exceeds the per-transaction cap.
- The signature is bound to one deployment: the portal address, L2 token, L1 chain ID and rollup version are baked into the enclave image and so into its PCR0.

## Who controls what

| Role | Powers | Removed by |
| --- | --- | --- |
| Portal owner | Approve enclave PCR0s, initialise the portal, force a freeze. | `renounceOwnership` after bootstrap. After that the set of accepted enclave images is final and only a canonical-rollup change can freeze the portal. |
| Enclave operator | Keep an enclave online, or not. | Users can pick any registered enclave. Operators can't read requests or forge signatures. |
| Anyone | Register an enclave whose PCR0 is approved, freeze after a rollup change, finish withdrawals and refunds. | n/a |

The approved PCR0 list is append-only. The way to stop trusting an image is to freeze the portal and let users recover through the refund paths.

## Known limitations

- **One custom token.** The enclave validates the `OxideToken` contract only.
- **Private only.** The token has no public balances. Its only contact with public state is deposits and withdrawals.
- **Authorisation is key-based.** The enclave authorises spends from knowledge of the owner's nullifier hiding key (NHK), not from account contract logic. If Aztec's private side were broken, balances held by accounts that depend only on account abstraction to authorise spends, such as escrow contracts, would be at risk.
- **Not autonomously composable.** All of these checks happen after the fact, off-chain. A contract can't check on its own that notes it receives are properly signed, so you can't build, for example, a swap contract that accepts Oxide tokens and pays out something else. See [L2 integration](/contracts/l2).
