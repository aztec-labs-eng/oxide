# Introduction

Oxide is a token portal between Ethereum (L1) and Aztec (L2). It escrows an ERC-20 on L1 and mints a private token on Aztec that can be moved back to L1 at any time.

What makes Oxide different from a plain portal is a second verifier. Aztec is in alpha, and a soundness bug in its private circuits could let an attacker mint tokens from nothing and drain everything the portal holds. Oxide puts a trusted execution environment (TEE) next to the circuits: an [AWS Nitro Enclave](https://aws.amazon.com/ec2/nitro/nitro-enclaves/) that independently checks every deposit, transfer and withdrawal and co-signs the result. The L1 portal only releases tokens when both the rollup and an enclave agree.

The enclave and the circuits are different code, with different trust assumptions and different attack surfaces. To steal escrowed tokens an attacker has to break both at once.

## What you can do with Oxide

| You want to | Start here |
| --- | --- |
| Understand the protocol | [How it works](./how-it-works), [Trust model](./trust-model) |
| Send tokens into Aztec from a Solidity contract | [L1 integration](/contracts/l1) |
| Use the Oxide token from an Aztec contract | [L2 integration](/contracts/l2) |
| Build a wallet or app that deposits, transfers and withdraws | [SDK](/sdk/) |
| Run a signing enclave | [Run an enclave](/enclave/) |
| Earn tips finishing deposits and withdrawals | [Relayers](/relayer/) |
| Bridge a new token or move to a new rollup | [Deploy a portal](/portal/) |
| See which tokens are bridged | [Supported assets](/supported-assets) |

## The moving parts

| Component | Where it lives | Role |
| --- | --- | --- |
| `OxidePortal` | Ethereum | Escrows the ERC-20, accepts deposits, releases withdrawals, allow-lists enclave images, registers enclave signers and runs the recovery paths after a freeze. |
| `OxideToken` | Aztec | Private token contract. Every note it creates carries an enclave signature. |
| Enclave | AWS Nitro | Stateless signer. Checks value conservation and signs the conditions under which new notes are spendable. Anyone can run one. |
| Enclave operator | EC2 host | Runs the enclave and a passthrough proxy. Untrusted: it only ever sees ciphertext. |
| Reward Pool | Ethereum | Lets third parties finish deposits and withdrawals for a tip, so users never need to send an L1 transaction. |
| Refund circuits | Ethereum (Honk verifiers) | Let users recover tokens straight from L1 if the rollup is frozen. |

## Status

Oxide is training-wheels infrastructure for Aztec's alpha. It supports a single, purely private token per portal and is deliberately narrow. Read the [known limitations](./trust-model#known-limitations) before you build on it.
