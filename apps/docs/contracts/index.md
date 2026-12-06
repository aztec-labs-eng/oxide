# Integrate in contracts

There are two places a contract can touch Oxide:

| Layer | What you can do | Page |
| --- | --- | --- |
| Ethereum | Deposit into Aztec on behalf of a user, receive withdrawals, read portal state, or pay into a stealth deposit address. | [L1: Solidity](./l1) |
| Aztec | Call the `OxideToken` from your own contract, within the limits of its signing model. | [L2: Aztec](./l2) |

Most integrations are on L1. On L2, read the [composability limits](./l2#composability) before you design around holding Oxide tokens in a contract.
