---
layout: home

hero:
  name: Oxide
  text: A TEE co-signed token portal for Aztec
  tagline: Bridge an ERC-20 between Ethereum and Aztec with a second, independent check on every private transfer.
  image:
    src: /logo.svg
    alt: Oxide
  actions:
    - theme: brand
      text: Get started
      link: /guide/introduction
    - theme: alt
      text: SDK
      link: /sdk/
    - theme: alt
      text: Run an enclave
      link: /enclave/

features:
  - title: Defence in depth
    details: An AWS Nitro enclave re-checks value conservation on every operation. Stealing escrowed tokens needs a bug in Aztec's private circuits and a broken enclave at the same time.
    link: /guide/trust-model
  - title: Integrate in contracts
    details: Deposit into Aztec from any Solidity contract with one call, and receive withdrawals at any L1 address.
    link: /contracts/
  - title: TypeScript SDK
    details: Deposit, transfer, withdraw and recover after a freeze. The SDK builds the proofs, talks to the enclave over an encrypted channel and submits the transactions.
    link: /sdk/
  - title: Anyone can run an enclave
    details: Build the reproducible image, check its PCR0, and register it on the portal without permission once its measurement is allow-listed.
    link: /enclave/
  - title: Run a relayer
    details: Earn tips by sweeping stealth deposits into Aztec and finishing withdrawals on L1. Relayers are permissionless and can't touch user tokens.
    link: /relayer/
  - title: Supported assets
    details: Each portal escrows exactly one ERC-20. See what is live and what a token needs to be bridged.
    link: /supported-assets
  - title: Deploy a portal
    details: Stand up the L1 portal, the L2 token and the enclave set for a new asset or rollup version.
    link: /portal/
---
