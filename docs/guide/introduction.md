# Introduction

Oxide is a token bridge between Ethereum (L1) and Aztec (L2). A portal contract on Ethereum holds an ERC-20. A token contract on Aztec gives its holders a private balance of that ERC-20. A holder can move the balance back to Ethereum at any time.

Aztec is in alpha. A soundness bug in its private circuits could let an attacker create tokens from nothing and drain the portal. Oxide adds a second verifier, an [AWS Nitro Enclave](https://aws.amazon.com/ec2/nitro/nitro-enclaves/). The enclave checks each transfer and withdrawal and signs the result. The portal releases tokens only when the rollup and an enclave both agree.

The enclave and the circuits are different code with different trust assumptions. To steal the tokens in the portal, an attacker must break both.

## What you can do

| To | Read |
| --- | --- |
| Understand the protocol | [How it works](./how-it-works) |
| Deposit into Aztec from a Solidity contract | [L1 integration](/contracts/l1) |
| Act on withdrawn tokens on Ethereum | [Write an executor](/contracts/l1#receive-a-withdrawal-write-an-executor) |
| Use the Oxide token from an Aztec contract | [L2 integration](/contracts/l2) |
| Build a wallet that deposits, transfers and withdraws | [SDK](/sdk/) |
| Run a signing enclave | [Run an enclave](/enclave/) |
| Send Ethereum transactions for users | [Relayers](/relayer/) |
| Bridge a new token | [Deploy a portal](/portal/) |
| See which tokens are bridged | [Supported assets](/supported-assets) |

## The parts

| Part | Where | Role |
| --- | --- | --- |
| `OxidePortal` | Ethereum | Holds the ERC-20. Takes deposits, pays withdrawals and refunds to executors, and freezes when Aztec moves to a new rollup. It has no owner. |
| `TeeRegistry` | Ethereum | Registers enclaves that run its one PCR0. Each portal checks enclave signatures against it. |
| `PortalFactory` | Ethereum | Deploys portals that share one `TeeRegistry`, one rollup version and one set of refund verifiers. |
| `OxideToken` | Aztec | The private token. Each note it creates carries an enclave signature. |
| Enclave | AWS Nitro | A stateless signer. It checks value conservation and signs the conditions under which new notes can be spent. |
| Enclave host | EC2 | Runs the enclave and a proxy. The host is not trusted. It sees only ciphertext. |
| Executor | Ethereum | A contract that a withdrawal or refund names. The portal sends it the tokens and calls it. |
| Refund verifiers | Ethereum | Honk verifiers for the three refund circuits. After a freeze, users recover tokens on Ethereum with them. |

## Limitations

- Each portal holds one token, and the token is private only. It has no public balances.
- The enclave checks only the `OxideToken` contract.
- A contract cannot check that the Oxide notes it receives are signed, so you cannot build, for example, a swap contract that accepts them. See [L2 integration](/contracts/l2#composability).

Relayers, stealth deposit addresses and the executors that zk.money uses are periphery. zk.money runs them, and their code is in the zk.money repository. See [Relayers](/relayer/).
