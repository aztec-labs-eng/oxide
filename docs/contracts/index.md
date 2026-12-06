# Integrate in contracts

A contract can integrate with Oxide on two layers:

| Layer | What you can do | Page |
| --- | --- | --- |
| Ethereum | Deposit into Aztec for a user, act on the tokens of a withdrawal with an executor, and read portal state. | [L1: Solidity](./l1) |
| Aztec | Call the `OxideToken` from your own contract, within the limits of its signing model. | [L2: Aztec](./l2) |

Most integrations are on L1. On L2, read the [composability limits](./l2#composability) before you design a contract that holds Oxide tokens.
