---
layout: home

hero:
  name: Oxide
  text: A token bridge between Ethereum and Aztec
  tagline: Move ERC-20 tokens from Ethereum into a private balance on Aztec. Aztec proofs and an AWS Nitro enclave both check each transaction.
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
  - title: Two independent checks
    details: An enclave checks that each operation conserves value. To take tokens from the portal, an attacker must break Aztec's private circuits and the enclave.
    link: /guide/how-it-works
  - title: Integrate in contracts
    details: Deposit from a Solidity contract with one call. Write an executor to act on the tokens of a withdrawal.
    link: /contracts/
  - title: TypeScript SDK
    details: Deposit, transfer, withdraw and refund after a freeze. The SDK collects the proofs, seals each request to an enclave and sends the transactions.
    link: /sdk/
  - title: Run an enclave
    details: Any funded Ethereum account can register an enclave that runs the PCR0 of the TeeRegistry.
    link: /enclave/
  - title: Relayers
    details: Relayers send the Ethereum transactions for deposits and withdrawals, so users need no ETH. External operators run them.
    link: /relayer/
  - title: Supported assets
    details: The mainnet bridges, their L1 tokens and their limits.
    link: /supported-assets
  - title: Deploy a portal
    details: A bridge factory deploys one portal for each token. All its portals share one TeeRegistry and one enclave image.
    link: /portal/
---
